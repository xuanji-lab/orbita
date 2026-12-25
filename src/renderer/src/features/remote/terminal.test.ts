import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { lineVerdict, type LineCheckDone, type LineMeasured } from "../../../../shared/remote-line.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { LINK_IDS, type ComputerLinks, type LinkReason, type LinkState } from "../../../../shared/remote-links.ts";
import {
  adviceOf,
  cellText,
  eventsOfResults,
  joinStep,
  measureLines,
  linkLines,
  measureStep,
  measureTerminal,
  NO_JOIN,
  NO_MEASURE,
  sshCommandOf,
  terminalLines,
  type JoinEvent,
  type LinkLog,
  type MeasureEvent,
  type TermLine,
} from "./terminal.ts";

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

function links(states: LinkState[], reasons: (LinkReason | null)[] = []): ComputerLinks {
  const list = LINK_IDS.map((id, index) => ({ id, state: states[index] ?? "todo", reason: reasons[index] ?? null }));
  const first = list.findIndex((link) => link.state !== "ok");
  return { links: list, firstNotOk: first < 0 ? null : first, okCount: list.filter((link) => link.state === "ok").length };
}

function log(of: ComputerLinks, patch: Partial<LinkLog> = {}): LinkLog {
  return { links: of, words: null, verified: null, codeUsed: false, name: "林夕", invited: false, hostChecking: false, shown: null, ...patch };
}

const texts = (lines: readonly TermLine[]): string[] =>
  lines.map((line) => {
    if (line.kind === "command") return `$ ${line.text}`;
    if (line.kind === "words") return `${line.bad ? "!" : ""}${line.text}`;
    if (line.kind === "link") return `${line.ok ? "" : "!"}${line.text}`;
    if (line.kind === "note") return `> ${line.text}`;
    return `${line.cells.map((cell) => cellText(cell, rows)).join("")}|${line.word ?? ""}`;
  });

describe("终端：命令是应用连过去的那个目标", () => {
  it("带端口写成 -p，没有用户只写主机；写不出的地址原样跟在 ssh 后面", () => {
    deepStrictEqual(
      [sshCommandOf("dev@box"), sshCommandOf("dev@relay.example.net:2223"), sshCommandOf("box"), sshCommandOf("bad host")],
      ["ssh dev@box", "ssh -p 2223 dev@relay.example.net", "ssh box", "ssh bad host"],
    );
  });
});

describe("终端：量线路的进度一条一条来", () => {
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

  it("只有第一条正是上面那条命令时才不重打；加入时走的那条排在后面的，照样打它的命令", () => {
    const run = eventsOfResults([DEAD, TS]).reduce(measureStep, NO_MEASURE);
    deepStrictEqual(texts(measureLines(run, TS.ssh, m)).filter((line) => line.startsWith("$")), ["$ ssh dev@labbox", "$ ssh dev@labbox.example.ts.net"]);
    deepStrictEqual(texts(measureLines(run, DEAD.ssh, m)).filter((line) => line.startsWith("$")), ["$ ssh dev@labbox.example.ts.net"]);
  });

  it("一次回来的几条按量的先后排成事件：每条 start 加 done，最后 end", () => {
    deepStrictEqual(
      eventsOfResults([RELAY, DEAD]).map((event) => `${event.type}${"line" in event ? event.line : ""}`),
      ["start0", "done0", "start1", "done1", "end"],
    );
    deepStrictEqual(eventsOfResults([{ ssh: "x", kind: "direct", measuredAt: 1, outcome: "cancelled" }]).at(-1), { type: "end", cancelled: true });
  });

  it("十格每格五个字符、靠右；丢了的写一道横线；还没回来的不占位", () => {
    deepStrictEqual([cellText(22, rows), cellText(1840, rows), cellText(null, rows), cellText(undefined, rows), cellText(21.6, rows)], ["   22", " 1840", "    -", "", "   22"]);
  });

  it("每条线：命令、十个数、量完之后的那个字；连不上的打原话（红）和一句没量成", () => {
    const run = eventsOfResults([RELAY, DEAD]).reduce(measureStep, NO_MEASURE);
    deepStrictEqual(texts(measureTerminal(run, "走中转站。", m)), [
      "$ ssh -p 2223 dev@relay.example.net",
      "  170  182  176  190  185  178  181  188  175  179|能用",
      "$ ssh dev@labbox",
      "!ssh: connect to host labbox port 22: Operation timed out",
      "> 没量成：连接超时",
      "> 走中转站。",
    ]);
  });

  it("没量完不出建议；正在量的那条只有命令和已经回来的几格", () => {
    const run = [{ type: "start", line: 0, lines: 1, ssh: TS.ssh, kind: "tailscale" } as const, { type: "echo", line: 0, n: 1, ms: 22 } as const].reduce(measureStep, NO_MEASURE);
    deepStrictEqual(texts(measureTerminal(run, "走 Tailscale。", m)), ["$ ssh dev@labbox.example.ts.net", "   22|"]);
  });
});

describe("终端：最后一行是固定规则给的建议", () => {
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
    strictEqual(adviceOf([slow], null, rows, m), `走直连：270 毫秒，10 次都通。 ${m.remedy.slow}`);
  });

  it("一条都不能用、什么都没量：没量成 / 不说", () => {
    strictEqual(adviceOf([DEAD], null, rows, m), rows.advice.none);
    strictEqual(adviceOf([], null, rows, m), null);
  });
});

describe("终端：「[n/5]」只从五个环节来", () => {
  it("五环都成：命令后面五行，没有说明", () => {
    deepStrictEqual(texts(terminalLines({ ssh: "dev@gpubox", log: log(links(["ok", "ok", "ok", "ok", "ok"])), measure: null, advice: null, stopNote: null }, rows, m)), [
      "$ ssh dev@gpubox",
      "[1/5] 连上了",
      "[2/5] 是这台",
      "[3/5] 它认识你了",
      "[4/5] 名字　林夕",
      "[5/5] 那边的智能体能用",
    ]);
  });

  it("连不上：命令、ssh 的原话（红）、红的 [1/5]、一句固定的说明，后面不再打", () => {
    const of = links(["broken", "ok", "ok", "ok", "ok"], ["timeout"]);
    deepStrictEqual(texts(terminalLines({ ssh: "dev@gpu-lab", log: log(of, { words: "ssh: connect to host gpu-lab port 22: Operation timed out" }), measure: null, advice: null, stopNote: null }, rows, m)), [
      "$ ssh dev@gpu-lab",
      "!ssh: connect to host gpu-lab port 22: Operation timed out",
      "![1/5] 连不上",
      `> ${rows.explain.timeout}`,
    ]);
  });

  it("那边的智能体不能用：前四行成，红的 [5/5] 与说明；没有 ssh 原话", () => {
    const lines = terminalLines({ ssh: "alex@mac-mini", log: log(links(["ok", "ok", "ok", "ok", "broken"], [null, null, null, null, "login-expired"])), measure: null, advice: null, stopNote: null }, rows, m);
    deepStrictEqual(texts(lines).slice(-2), ["![5/5] 那边的 Claude Code 登录过期了", `> ${rows.explain["login-expired"]}`]);
    strictEqual(lines.filter((line) => line.kind === "words").length, 0);
  });

  it("要人动手的那一环停下，只写要做的那一句；按邀请里的指纹自己核对时不写", () => {
    const host = links(["ok", "todo"]);
    deepStrictEqual(linkLines(log(host), 0, 4, rows), { lines: [{ kind: "link", n: 1, ok: true, text: "[1/5] 连上了" }, { kind: "note", text: rows.todo.host }], stopped: true });
    deepStrictEqual(linkLines(log(host, { hostChecking: true }), 0, 4, rows).lines.length, 1);
    deepStrictEqual(texts(linkLines(log(links(["ok", "ok", "todo"]), { invited: true }), 0, 4, rows).lines).at(-1), `> ${rows.todo.admitted(true)}`);
    deepStrictEqual(texts(linkLines(log(links(["ok", "ok", "ok", "todo"])), 0, 4, rows).lines).at(-1), `> ${rows.todo.named}`);
  });

  it("停在指纹或公钥那一环：要人看的那一行（指纹 / 公钥）印在说明前面，不是红的；没有要人做的事时不印", () => {
    const host = linkLines(log(links(["ok", "todo"]), { shown: "SHA256:abc" }), 0, 4, rows).lines;
    deepStrictEqual(host.slice(1), [{ kind: "words", text: "SHA256:abc", bad: false }, { kind: "note", text: rows.todo.host }]);
    const key = texts(linkLines(log(links(["ok", "ok", "todo"]), { shown: "ssh-ed25519 AAAA me@x" }), 0, 4, rows).lines);
    deepStrictEqual(key.slice(-2), ["ssh-ed25519 AAAA me@x", `> ${rows.todo.admitted(false)}`]);
    strictEqual(linkLines(log(links(["ok", "todo"]), { shown: "SHA256:abc", hostChecking: true }), 0, 4, rows).lines.length, 1);
  });

  it("第 2、3 环成立的方式写在同一行：指纹和邀请一致、邀请码已用", () => {
    const lines = texts(linkLines(log(links(["ok", "ok", "ok", "todo"]), { verified: "invitation", codeUsed: true }), 0, 2, rows).lines);
    deepStrictEqual(lines, ["[1/5] 连上了", "[2/5] 是这台　指纹和邀请里的一致", "[3/5] 它认识你了　邀请码已用"]);
  });

  it("量线路接在 [3/5] 后面、第一条不重打命令；量完才有建议；后两环接在建议后面", () => {
    const run = eventsOfResults([measured("dev@freshbox", "direct", [48, 52, 50, 55, 47, 51, 49, 53, 50, 52]), TS]).reduce(measureStep, NO_MEASURE);
    const lines = texts(terminalLines({ ssh: "dev@freshbox", log: log(links(["ok", "ok", "ok", "ok", "ok"])), measure: run, advice: "走直连。", stopNote: null }, rows, m));
    deepStrictEqual(lines, [
      "$ ssh dev@freshbox",
      "[1/5] 连上了",
      "[2/5] 是这台",
      "[3/5] 它认识你了",
      "   48   52   50   55   47   51   49   53   50   52|好",
      "$ ssh dev@labbox.example.ts.net",
      "   22   25   24   21   26   23   25   24   22   27|好",
      "> 走直连。",
      "[4/5] 名字　林夕",
      "[5/5] 那边的智能体能用",
    ]);
  });

  it("量线路还没完：打到正在量的那一格为止，建议、后两环和要人做的那一句都还不打（之后只往下接，不往中间插）", () => {
    const named = log(links(["ok", "ok", "ok", "todo"]));
    const at = (run: typeof NO_MEASURE) => texts(terminalLines({ ssh: "dev@freshbox", log: named, measure: run, advice: "走直连。", stopNote: null }, rows, m));
    deepStrictEqual(at(NO_MEASURE), ["$ ssh dev@freshbox", "[1/5] 连上了", "[2/5] 是这台", "[3/5] 它认识你了"]);
    const events: MeasureEvent[] = [
      { type: "start", line: 0, lines: 2, ssh: "dev@freshbox", kind: "direct" },
      { type: "echo", line: 0, n: 1, ms: 48 },
      { type: "done", line: 0, result: measured("dev@freshbox", "direct", [48, 52, 50, 55, 47, 51, 49, 53, 50, 52]) },
      { type: "start", line: 1, lines: 2, ssh: TS.ssh, kind: "tailscale" },
      { type: "done", line: 1, result: TS },
      { type: "end", cancelled: false },
    ];
    let before: string[] = [];
    for (let count = 0; count <= events.length; count += 1) {
      const now = at(events.slice(0, count).reduce(measureStep, NO_MEASURE));
      const kept = before.slice(0, -1);
      deepStrictEqual(now.slice(0, kept.length), kept, `第 ${count} 个事件之后前面的行变了`);
      before = now;
    }
    deepStrictEqual(before.slice(-2), ["> 走直连。", `> ${rows.todo.named}`]);
  });

  it("前三环没成就不量、不打后两环；链路之外停下的原因接在最后", () => {
    const run = eventsOfResults([TS]).reduce(measureStep, NO_MEASURE);
    const lines = texts(terminalLines({ ssh: "dev@x", log: log(links(["ok", "todo"]), { hostChecking: true }), measure: run, advice: "a", stopNote: "邀请对不上。" }, rows, m));
    deepStrictEqual(lines, ["$ ssh dev@x", "[1/5] 连上了", "> 邀请对不上。"]);
    deepStrictEqual(texts(terminalLines({ ssh: "dev@x", log: null, measure: null, advice: null, stopNote: null }, rows, m)), ["$ ssh dev@x"]);
  });

  it("任何一种五环的组合：成立的那几行恰好是从头连着成立的那几环，红的那一行恰好是第一个断了的", () => {
    const all: LinkState[] = ["ok", "broken", "todo"];
    for (let code = 0; code < 3 ** 5; code += 1) {
      const states = LINK_IDS.map((_, index) => all[Math.floor(code / 3 ** index) % 3] ?? "todo");
      const of = links(states, states.map((state) => (state === "broken" ? "timeout" : null)));
      const lines = terminalLines({ ssh: "dev@x", log: log(of), measure: null, advice: null, stopNote: null }, rows, m).filter((line) => line.kind === "link");
      const leading = of.firstNotOk ?? 5;
      deepStrictEqual(lines.filter((line) => line.kind === "link" && line.ok).map((line) => (line.kind === "link" ? line.n : 0)), Array.from({ length: leading }, (_, i) => i + 1), states.join());
      const red = lines.filter((line) => line.kind === "link" && !line.ok).map((line) => (line.kind === "link" ? line.n : 0));
      deepStrictEqual(red, of.firstNotOk !== null && states[of.firstNotOk] === "broken" ? [of.firstNotOk + 1] : [], states.join());
    }
  });
});

describe("终端的画法", () => {
  const css = readFileSync(new URL("./terminal.css", import.meta.url), "utf8");
  const tsx = readFileSync(new URL("./Terminal.tsx", import.meta.url), "utf8");
  const tokens = readFileSync(new URL("../../../../../design-system/tokens/colors.css", import.meta.url), "utf8");

  it("每个主题下都是黑底绿字：只用 --color-terminal-*，这几个颜色只在根块声明一次", () => {
    const colours = [...css.matchAll(/(?:^|[;{\s])(color|background|outline)\s*:\s*([^;]+);/g)].map((match) => match[2] ?? "");
    ok(colours.length >= 4);
    for (const value of colours) ok(/var\(--color-terminal-(bg|fg|dim|bad)\)/.test(value), value);
    for (const name of ["bg", "fg", "dim", "bad"]) strictEqual(tokens.split(`--color-terminal-${name}:`).length - 1, 1, name);
  });

  it("应用的等宽字，一种字样", () => {
    ok(css.includes("font-family: var(--font-family-mono);"));
    strictEqual([...css.matchAll(/font-size:/g)].length, 1);
  });

  it("红只给没成的那一环与 ssh 的原话", () => {
    deepStrictEqual([...tsx.matchAll(/"term-bad"/g)].length, 2);
    ok(tsx.includes('line.bad ? "term-bad" : "term-dim"'));
    ok(tsx.includes('line.ok ? undefined : "term-bad"'));
  });

  it("读屏当一段记录；在做的时候有光标、做完没有；减少动效时整行出现、光标不闪", () => {
    ok(tsx.includes('role="log"'));
    ok(tsx.includes("{props.working && index === props.lines.length - 1 && <span className=\"term-cursor\" aria-hidden=\"true\" />}"));
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    ok(/\.term-cmd\[data-typing\] \{\s*animation: none;/.test(reduced));
    ok(/\.term-cursor,\s*\.term-cmd\[data-typing\] \+ \.term-cursor \{\s*animation: none;/.test(reduced));
  });

  it("命令还在打字时光标先不出现，打完才在行尾闪", () => {
    ok(/\.term-cmd\[data-typing\] \+ \.term-cursor \{\s*animation:\s*term-wait calc\(var\(--term-chars\) \* 18ms\)/.test(css));
    ok(tsx.includes('style={line.kind === "command" ? ({ "--term-chars": line.text.length } as CSSProperties) : undefined}'));
  });

  it("长的命令、原话、公钥像真的终端一样在框里折行：没有横向滚动条，也不截断", () => {
    ok(/\.term \{[^}]*min-width: 0;/.test(css));
    ok(!/overflow-x|overflow: hidden|white-space: pre;|text-overflow/.test(css));
    ok(/\.term-line \{\s*white-space: pre-wrap;\s*overflow-wrap: anywhere;/.test(css));
  });
});

describe("终端：第一条连不上，从邀请的另一条加入", () => {
  const dead = { line: 0, ssh: "dev@teamhost", kind: "direct" as const, outcome: "unreachable" as const, reason: "timeout" as const, fingerprint: null, detail: "ssh: connect to host teamhost port 22: Operation timed out" };
  const foreign = { line: 1, ssh: "dev@teamhost.example.ts.net", kind: "tailscale" as const, outcome: "mismatch" as const, reason: null, fingerprint: "SHA256:foreign", detail: "" };
  const good = { line: 2, ssh: "dev@relay.example.net:2223", kind: "relay" as const, outcome: "offered" as const, reason: null, fingerprint: "SHA256:ok", detail: "" };
  const events: JoinEvent[] = [
    { type: "start", line: 0, lines: 3, ssh: dead.ssh, kind: "direct" },
    { type: "tried", line: 0, result: dead },
    { type: "start", line: 1, lines: 3, ssh: foreign.ssh, kind: "tailscale" },
    { type: "tried", line: 1, result: foreign },
    { type: "start", line: 2, lines: 3, ssh: good.ssh, kind: "relay" },
    { type: "tried", line: 2, result: good },
    { type: "end", cancelled: false },
  ];
  const at = (count: number, ssh = good.ssh) =>
    texts(terminalLines({ ssh, join: events.slice(0, count).reduce(joinStep, NO_JOIN), log: log(links(["ok", "ok", "ok", "todo"])), measure: null, advice: null, stopNote: null }, rows, m));

  it("start 就打那一条的命令（一条连不上的要等到 30 秒，光标在它后面）；tried 才接原话与为什么换下一条", () => {
    deepStrictEqual(at(1), ["$ ssh dev@teamhost"]);
    deepStrictEqual(at(2), ["$ ssh dev@teamhost", "!ssh: connect to host teamhost port 22: Operation timed out", `> ${rows.joinTry.unreachable}`]);
    deepStrictEqual(at(4).slice(3), ["$ ssh dev@teamhost.example.ts.net", "!它出示的主机指纹：SHA256:foreign", `> ${rows.joinTry.mismatch}`]);
  });

  it("试完：接着加的那一条只打一次命令，后面是五个环节；之前每一步打出来的行都原样留着", () => {
    const done = at(7);
    deepStrictEqual(done.slice(6), ["$ ssh -p 2223 dev@relay.example.net", "[1/5] 连上了", "[2/5] 是这台", "[3/5] 它认识你了", `> ${rows.todo.named}`]);
    strictEqual(done.filter((line) => line === "$ ssh -p 2223 dev@relay.example.net").length, 1);
    for (let count = 1; count < events.length; count += 1) {
      const before = at(count);
      deepStrictEqual(at(count + 1).slice(0, before.length), before, `第 ${count + 1} 个事件改了前面的行`);
    }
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

describe("终端：加入之后量线路，试过没用上的不再打一遍", () => {
  const dead = { line: 0, ssh: "dev@teamhost", kind: "direct" as const, outcome: "unreachable" as const, reason: "timeout" as const, fingerprint: null, detail: "ssh: connect to host teamhost port 22: Operation timed out" };
  const foreign = { line: 1, ssh: "dev@teamhost.example.ts.net", kind: "tailscale" as const, outcome: "mismatch" as const, reason: null, fingerprint: "SHA256:foreign", detail: "" };
  const good = { line: 2, ssh: RELAY.ssh, kind: "relay" as const, outcome: "offered" as const, reason: null, fingerprint: "SHA256:ok", detail: "" };
  const join = [dead, foreign, good].reduce(
    (run, result) => joinStep(joinStep(run, { type: "start", line: result.line, lines: 3, ssh: result.ssh, kind: result.kind }), { type: "tried", line: result.line, result }),
    NO_JOIN,
  );
  const joined = joinStep(join, { type: "end", cancelled: false });
  const LATER: LineCheckDone = { ssh: "dev@later.example.ts.net", kind: "tailscale", measuredAt: 1, outcome: "unreachable", reason: "host-key-changed", detail: "host key read from the server: SHA256:x" };
  const screen = (results: LineCheckDone[], invitedMeasure: boolean) =>
    texts(
      terminalLines(
        { ssh: RELAY.ssh, join: joined, log: log(links(["ok", "ok", "ok", "todo"])), measure: eventsOfResults(results).reduce(measureStep, NO_MEASURE), invitedMeasure, advice: "走中转站。", stopNote: null },
        rows,
        m,
      ),
    );

  it("第 3 环后面直接是加入走的那条的十个数，不再打它的命令；连不上的、钥不对的都只出现一次", () => {
    const lines = screen([RELAY], true);
    const third = lines.indexOf("[3/5] 它认识你了");
    ok(third > 0);
    ok(!(lines[third + 1] ?? "").startsWith("$ "), lines[third + 1]);
    strictEqual(lines.filter((line) => line === "$ ssh -p 2223 dev@relay.example.net").length, 1);
    strictEqual(lines.filter((line) => line === "$ ssh dev@teamhost").length, 1);
    strictEqual(lines.filter((line) => line === "$ ssh dev@teamhost.example.ts.net").length, 1);
    deepStrictEqual(lines.slice(third + 2), ["> 走中转站。", `> ${rows.todo.named}`]);
  });

  it("没试过的那条量的时候出示的钥不在邀请里：说「不在邀请里」，不说本机记着的变了", () => {
    const lines = screen([RELAY, LATER], true);
    ok(lines.includes(`> ${rows.joinTry.notInvited}`));
    ok(!rows.joinTry.notInvited.includes("换下一条"));
    ok(!lines.includes(`> ${measureLines(eventsOfResults([LATER]).reduce(measureStep, NO_MEASURE), null, m).map((line) => (line.kind === "note" ? line.text : "")).join("")}`));
  });

  it("加入走的那条自己照本机记着的核：它的钥变了还是本机记着的那一句", () => {
    const home: LineCheckDone = { ssh: RELAY.ssh, kind: "relay", measuredAt: 1, outcome: "unreachable", reason: "host-key-changed", detail: "" };
    const lines = screen([home], true);
    ok(!lines.includes(`> ${rows.joinTry.notInvited}`));
  });

  it("存下的那台（不是量邀请）还是本机记着的那一句", () => {
    const own = measureLines(eventsOfResults([LATER]).reduce(measureStep, NO_MEASURE), null, m).at(-1);
    ok(own !== undefined && own.kind === "note" && own.text !== rows.joinTry.notInvited);
    ok(typeof own.text === "string" && own.text.length > 0);
    const lines = screen([RELAY, LATER], false);
    ok(!lines.includes(`> ${rows.joinTry.notInvited}`));
    ok(lines.includes(`> ${own.text}`));
  });

  it("只有出示的钥不对才说「不在邀请里」：没试过的那条连不上照样说连不上的原因", () => {
    const silent: LineCheckDone = { ssh: "dev@later.example.ts.net", kind: "tailscale", measuredAt: 1, outcome: "unreachable", reason: "timeout", detail: "ssh: connect to host later port 22: Operation timed out" };
    const own = measureLines(eventsOfResults([silent]).reduce(measureStep, NO_MEASURE), null, m).at(-1);
    ok(own !== undefined && own.kind === "note");
    const lines = screen([RELAY, silent], true);
    ok(lines.includes(`> ${own.text}`));
    ok(!lines.includes(`> ${rows.joinTry.notInvited}`));
  });
});

describe("终端：存下之后默认选最好那条时量的，接在第 5 环后面", () => {
  const all = log(links(["ok", "ok", "ok", "ok", "ok"]));
  const at = (after: typeof NO_MEASURE | null, afterAdvice: string | null, of = all) =>
    texts(terminalLines({ ssh: "dev@freshbox", log: of, measure: null, advice: null, stopNote: null, after, afterAdvice }, rows, m));

  it("来回随到随打，量完才接建议；只来了 end（用了邀请时量的结果）就什么都不多打", () => {
    const half = [{ type: "start", line: 0, lines: 2, ssh: TS.ssh, kind: "tailscale" } as const, { type: "echo", line: 0, n: 1, ms: 22 } as const].reduce(measureStep, NO_MEASURE);
    deepStrictEqual(at(half, "走 Tailscale。").slice(-3), ["[5/5] 那边的智能体能用", "$ ssh dev@labbox.example.ts.net", "   22|"]);
    const ended = eventsOfResults([TS]).reduce(measureStep, NO_MEASURE);
    deepStrictEqual(at(ended, "走 Tailscale。").slice(-1), ["> 走 Tailscale。"]);
    deepStrictEqual(at(measureStep(NO_MEASURE, { type: "end", cancelled: false }), null), at(null, null));
  });

  it("第 5 环还没成立（还在看、或坏了）时先不打，之后只往下接", () => {
    const ended = eventsOfResults([TS]).reduce(measureStep, NO_MEASURE);
    const waiting = at(ended, "走 Tailscale。", log(links(["ok", "ok", "ok", "ok", "todo"])));
    ok(!waiting.some((line) => line.startsWith("$ ssh dev@labbox")));
    const later = at(ended, "走 Tailscale。");
    deepStrictEqual(later.slice(0, waiting.length), waiting);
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
