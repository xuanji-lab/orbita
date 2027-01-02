import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { LINES_MAX, lineVerdict, type LineCheckDone, type LineKind, type LineSwitch, type LinesView, type LineView } from "../../../../shared/remote-line.ts";
import type { CloudRoute } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  addButtonsOf,
  addKindOf,
  backTargetOf,
  compareDue,
  LINE_COMPARE_FRESH_MS,
  lastResultsOf,
  lineActionBlocked,
  lineEditText,
  lineNameOf,
  lineRowsOf,
  measureOnOpen,
  orderedLinesOf,
  redrawOf,
  relayTrialOf,
  remeasureEnabled,
  switchedViewOf,
  switchLineOf,
} from "./lines-panel.ts";
import { adviceOf, eventsOfResults, lineFactOf, lineFactText, measureStep, NO_MEASURE, panelAdviceOf } from "./line-progress.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const NOW = 1_800_000_000_000;
const HOME = "dev@100.64.0.10";

function measuredAt(ssh: string, at: number, medianMs: number | null = 24): LineCheckDone {
  const failed = medianMs === null ? 10 : 0;
  return {
    ssh,
    kind: "direct",
    measuredAt: at,
    outcome: "measured",
    readyMs: 300,
    sent: 10,
    failed,
    timesMs: Array.from({ length: 10 }, () => medianMs),
    medianMs,
    slowestMs: medianMs,
    end: "complete",
    tailscale: null,
    verdict: lineVerdict({ kind: "direct", sent: 10, failed, medianMs, slowestMs: medianMs, tailscale: null }),
  };
}

function entry(address: string, patch: Partial<LineView> = {}, kind: CloudRoute["kind"] = "direct"): LineView {
  const line: CloudRoute = kind === "relay" ? { kind, address, relay: { host: "relay.example.net", port: 2224, account: "tunnel" } } : { kind, address };
  return { line, first: false, recorded: true, inUse: false, hostKey: "pinned", refused: null, last: null, ...patch };
}

function viewOf(lines: LineView[], patch: Partial<LinesView> = {}): LinesView {
  const used = lines.find((line) => line.inUse)?.line.address ?? HOME;
  return { computerId: "c1", lines, inUse: used, previous: null, lastSwitch: null, basis: null, helper: "lines", ...patch };
}

const switched = (from: string, to: string, by: LineSwitch["by"]): LineSwitch => ({ from, to, at: NOW - 1000, by, cause: null });

describe("点开「线路」时量不量", () => {
  it("还没读到线路、一条都没有：不量", () => {
    strictEqual(compareDue(null, NOW), false);
    strictEqual(compareDue(viewOf([]), NOW), false);
  });

  it("有一条没量过就量", () => {
    const view = viewOf([entry(HOME, { last: measuredAt(HOME, NOW - 1000), inUse: true }), entry("dev@b")]);
    strictEqual(compareDue(view, NOW), true);
    strictEqual(lastResultsOf(view, HOME), null);
  });

  it("每条都在 10 分钟内量过：不量，摆上次的结果；有一条到了 10 分钟就量", () => {
    strictEqual(LINE_COMPARE_FRESH_MS, 10 * 60_000);
    const fresh = viewOf([entry(HOME, { last: measuredAt(HOME, NOW - LINE_COMPARE_FRESH_MS + 1), inUse: true }), entry("dev@b", { last: measuredAt("dev@b", NOW - 5) })]);
    strictEqual(compareDue(fresh, NOW), false);
    deepStrictEqual(
      lastResultsOf(fresh, HOME)?.map((result) => result.ssh),
      [HOME, "dev@b"],
    );
    const due = viewOf([entry(HOME, { last: measuredAt(HOME, NOW - LINE_COMPARE_FRESH_MS), inUse: true }), entry("dev@b", { last: measuredAt("dev@b", NOW - 5) })]);
    strictEqual(compareDue(due, NOW), true);
    strictEqual(compareDue(due, NOW, LINE_COMPARE_FRESH_MS + 1), false);
  });
});

describe("线路列表：每行与按钮", () => {
  const lines = (): LineView[] => [
    entry("dev@gpubox.example.ts.net", { last: measuredAt("dev@gpubox.example.ts.net", NOW, 51) }, "tailscale"),
    entry(HOME, { inUse: true, recorded: false, last: measuredAt(HOME, NOW, 24) }, "tailscale"),
    entry("dev@relay.example.net:2224", { last: measuredAt("dev@relay.example.net:2224", NOW, null) }, "relay"),
    entry("dev@10.0.0.7"),
  ];
  const unreachable = (ssh: string): LineCheckDone => ({ ssh, kind: "direct", measuredAt: NOW, outcome: "unreachable", reason: "timeout", detail: "" });

  it("每行：种类、地址、中位数；一次都没回来、没量成写连不上；没量过两样都空；正在用的那条写一句，其余「走这条」", () => {
    const { rows } = lineRowsOf(viewOf(lines()), "manager", HOME, true);
    deepStrictEqual(
      rows.map((row) => [row.kind, row.address, row.medianMs, row.broken, row.inUse, row.action]),
      [
        ["tailscale", HOME, 24, false, true, "in-use"],
        ["tailscale", "dev@gpubox.example.ts.net", 51, false, false, "choose"],
        ["relay", "dev@relay.example.net:2224", null, true, false, "choose"],
        ["direct", "dev@10.0.0.7", null, false, false, "choose"],
      ],
    );
  });

  it("连不上（没连上）也写连不上", () => {
    const view = viewOf([entry("dev@a", { last: unreachable("dev@a") }), entry(HOME, { inUse: true })]);
    deepStrictEqual(
      lineRowsOf(view, "member", HOME, true).rows.map((row) => [row.medianMs, row.broken]),
      [
        [null, false],
        [null, true],
      ],
    );
  });

  it("管理员：额外的线路 ⋯ 里可删，加这台时走的那条与正在用的那条不可删；每行都留 ⋯ 那一列；末尾两个加的按钮", () => {
    const listed = lineRowsOf(viewOf(lines()), "manager", HOME, true);
    deepStrictEqual(
      listed.rows.map((row) => row.remove),
      [false, true, true, true],
    );
    strictEqual(listed.menuColumn, true);
    deepStrictEqual(listed.add, { address: true, relay: true });
  });

  it("这台此刻连不上：只有「加一个地址」，没有「加中转站」", () => {
    deepStrictEqual(lineRowsOf(viewOf(lines()), "manager", HOME, false).add, { address: true, relay: false });
  });

  it("加这台时走的那条记在互联电脑上也不可删（地址写法不同也认得）", () => {
    const view = viewOf([entry("dev@100.64.0.10:22", { recorded: true }), entry("dev@b"), entry("dev@c", { inUse: true })]);
    deepStrictEqual(
      lineRowsOf(view, "manager", HOME, true).rows.map((row) => row.remove),
      [false, true, false],
    );
  });

  it("互联电脑上没记着的那条（本机加这台时的地址）不可删，哪怕写法和这台记着的不一样", () => {
    const view = viewOf([entry("dev@b"), entry("dev@c"), entry("gpubox-alias", { recorded: false }), entry(HOME, { inUse: true })]);
    deepStrictEqual(
      lineRowsOf(view, "manager", HOME, true).rows.map((row) => row.remove),
      [false, true, true, false],
    );
  });

  it("互联电脑上只记着一条：那条也不能删（那边会说只剩这一条），也就没有 ⋯ 那一列", () => {
    const view = viewOf([entry("dev@gpubox.example.ts.net"), entry(HOME, { inUse: true, recorded: false })]);
    const listed = lineRowsOf(view, "manager", HOME, true);
    deepStrictEqual(
      listed.rows.map((row) => row.remove),
      [false, false],
    );
    strictEqual(listed.menuColumn, false);
  });

  it("普通成员：只能选，不能加减，没有 ⋯ 那一列", () => {
    const listed = lineRowsOf(viewOf(lines()), "member", HOME, true);
    ok(listed.rows.every((row) => !row.remove));
    strictEqual(listed.menuColumn, false);
    deepStrictEqual(listed.add, { address: false, relay: false });
    deepStrictEqual(
      listed.rows.map((row) => row.action),
      ["in-use", "choose", "choose", "choose"],
    );
  });

  it("那边的助手太旧（只认一条）：管理员也不能加减", () => {
    const listed = lineRowsOf(viewOf(lines(), { helper: "route-only" }), "manager", HOME, true);
    ok(listed.rows.every((row) => !row.remove));
    deepStrictEqual(listed.add, { address: false, relay: false });
  });

  it("记着的到了上限就不能再加；没记着的那条不算", () => {
    const full = Array.from({ length: LINES_MAX }, (_, index) => entry(`dev@10.0.0.${String(index + 1)}`));
    deepStrictEqual(lineRowsOf(viewOf([...full, entry(HOME, { recorded: false, inUse: true })]), "manager", HOME, true).add, { address: false, relay: false });
    deepStrictEqual(lineRowsOf(viewOf([...full.slice(1), entry(HOME, { recorded: false, inUse: true })]), "manager", HOME, true).add, { address: true, relay: true });
  });

  it("在量、在换、在删的时候「走这条」「换回去」按不下", () => {
    strictEqual(lineActionBlocked(null, false), false);
    strictEqual(lineActionBlocked(null, true), true);
    strictEqual(lineActionBlocked("dev@b", false), true);
  });
});

describe("换过线：一句话，换走的那一行是「换回去」", () => {
  const kindWord = (kind: "direct" | "tailscale" | "relay"): string => zh.cloud.line.kind[kind];
  const lines = [entry("dev@gpu-lab", { recorded: false }), entry("dev@relay.example.net:2224", { inUse: true }, "relay"), entry("dev@10.0.0.9")];
  const actions = (view: LinesView): string[] => lineRowsOf(view, "member", "dev@gpu-lab", true).rows.map((row) => row.action);

  it("没换过、换回去之后：不说，也没有「换回去」", () => {
    const quiet = viewOf(lines);
    strictEqual(
      switchLineOf(quiet, (address) => lineNameOf(quiet, address, kindWord), zh.cloud.lines),
      null,
    );
    deepStrictEqual(actions(quiet), ["choose", "in-use", "choose"]);
    const back = viewOf(lines, { lastSwitch: switched("dev@relay.example.net:2224", "dev@gpu-lab", "back"), previous: "dev@relay.example.net:2224" });
    strictEqual(
      switchLineOf(back, (address) => lineNameOf(back, address, kindWord), zh.cloud.lines),
      null,
    );
    strictEqual(backTargetOf(back), null);
    deepStrictEqual(actions(back), ["choose", "in-use", "choose"]);
  });

  it("软件自己换的：从哪条换到哪条；换走的那一行是「换回去」，不是「走这条」", () => {
    const view = viewOf(lines, { lastSwitch: switched("dev@gpu-lab", "dev@relay.example.net:2224", "failover"), previous: "dev@gpu-lab" });
    strictEqual(
      switchLineOf(view, (address) => lineNameOf(view, address, kindWord), zh.cloud.lines),
      "直连 dev@gpu-lab 连不上，这台设备自己换到了中转站 dev@relay.example.net:2224。",
    );
    strictEqual(backTargetOf(view), "dev@gpu-lab");
    deepStrictEqual(actions(view), ["back", "in-use", "choose"]);
  });

  it("地址写法不同也认得是同一条", () => {
    const view = viewOf(lines, { lastSwitch: switched("dev@gpu-lab:22", "dev@relay.example.net:2224", "person"), previous: "dev@gpu-lab:22" });
    deepStrictEqual(actions(view), ["back", "in-use", "choose"]);
  });

  it("人选的、加好后挑最快的：各一句；中英都有", () => {
    const person = viewOf(lines, { lastSwitch: switched("dev@gpu-lab", "dev@relay.example.net:2224", "person"), previous: "dev@gpu-lab" });
    strictEqual(switchLineOf(person, (address) => address, en.cloud.lines), "This device moved from dev@gpu-lab to dev@relay.example.net:2224.");
    const best = viewOf(lines, { lastSwitch: switched("dev@gpu-lab", "dev@relay.example.net:2224", "best"), previous: "dev@gpu-lab" });
    match(switchLineOf(best, (address) => address, zh.cloud.lines) ?? "", /更快的 dev@relay\.example\.net:2224/);
  });

  it("换之前那条不再记着、或记着的不是那条、或已不在列表里：只说，没有「换回去」", () => {
    const gone = viewOf(lines, { lastSwitch: switched("dev@old", "dev@relay.example.net:2224", "person"), previous: null });
    strictEqual(switchLineOf(gone, (address) => address, zh.cloud.lines), "这台设备从 dev@old 换到了 dev@relay.example.net:2224。");
    strictEqual(backTargetOf(gone), null);
    deepStrictEqual(actions(gone), ["choose", "in-use", "choose"]);
    const other = viewOf(lines, { lastSwitch: switched("dev@old", "dev@relay.example.net:2224", "person"), previous: "dev@gpu-lab" });
    strictEqual(backTargetOf(other), null);
    deepStrictEqual(actions(other), ["choose", "in-use", "choose"]);
    const unlisted = viewOf(lines, { lastSwitch: switched("dev@old", "dev@relay.example.net:2224", "person"), previous: "dev@old" });
    strictEqual(backTargetOf(unlisted), "dev@old");
    deepStrictEqual(actions(unlisted), ["choose", "in-use", "choose"]);
  });

  it("开着时本机换了线：只认这台的", () => {
    const view = viewOf(lines);
    const event = { computerId: "c1", switch: switched("dev@gpu-lab", "dev@relay.example.net:2224", "failover"), view };
    strictEqual(switchedViewOf(event, "c1"), view);
    strictEqual(switchedViewOf(event, "c2"), null);
  });

  it("线路的名字：种类加地址；不在列表里的只写地址", () => {
    const view = viewOf(lines);
    strictEqual(lineNameOf(view, "dev@relay.example.net:2224", kindWord), "中转站 dev@relay.example.net:2224");
    strictEqual(lineNameOf(view, "dev@gone", kindWord), "dev@gone");
  });
});

describe("加一个地址：从地址认种类", () => {
  it("像 Tailscale 的当 Tailscale，其余当直连，不合格的是 null", () => {
    strictEqual(addKindOf("dev@gpubox.example.ts.net"), "tailscale");
    strictEqual(addKindOf(" dev@100.64.0.10 "), "tailscale");
    strictEqual(addKindOf("dev@10.0.0.7"), "direct");
    strictEqual(addKindOf("box:2222"), "direct");
    strictEqual(addKindOf(""), null);
    strictEqual(addKindOf("dev@"), null);
  });
});

describe("加 / 删没成时的话", () => {
  it("上限带数字；读主机钥匙那几种照以前试连中转站的说法；其余按加线路的说法", () => {
    strictEqual(lineEditText("too-many", "gpubox", zh.cloud.route, zh.cloud.lines, zh.remote.configUnreadable), `最多 ${String(LINES_MAX)} 条。`);
    strictEqual(lineEditText("mismatch", "gpubox", zh.cloud.route, zh.cloud.lines, zh.remote.configUnreadable), zh.cloud.route.result.mismatch("gpubox"));
    strictEqual(lineEditText("password-on", "gpubox", zh.cloud.route, zh.cloud.lines, zh.remote.configUnreadable), zh.cloud.route.tryBlocked);
    strictEqual(lineEditText("timeout", "gpubox", en.cloud.route, en.cloud.lines, en.remote.configUnreadable), en.cloud.route.result.timeout);
    strictEqual(lineEditText("last-line", "gpubox", zh.cloud.route, zh.cloud.lines, zh.remote.configUnreadable), "只剩这一条了。");
    strictEqual(lineEditText("config-damaged", "gpubox", en.cloud.route, en.cloud.lines, en.remote.configUnreadable), en.remote.configUnreadable);
  });

  it("加中转站：成了说加上的是互联电脑上记着的最后一条；没对上主机钥匙照以前说；其余按加线路说", () => {
    const view = viewOf([entry("dev@10.0.0.7"), entry("dev@relay.example.net:2230", {}, "relay"), entry(HOME, { recorded: false, inUse: true })]);
    deepStrictEqual(relayTrialOf({ ok: true, view }), { outcome: "match", address: "dev@relay.example.net:2230" });
    deepStrictEqual(relayTrialOf({ ok: false, failure: "mismatch", detail: "x" }), { outcome: "mismatch", detail: "x" });
    deepStrictEqual(relayTrialOf({ ok: false, failure: "duplicate", detail: "x" }), { outcome: "line", failure: "duplicate" });
  });
});

describe("页面接线（读源码）", () => {
  const panel = readSource(new URL("./LinesPanel.tsx", import.meta.url));
  const settings = readSource(new URL("./CloudSettings.tsx", import.meta.url));
  const between = (from: string, to: string): string => {
    const start = panel.indexOf(from);
    const end = panel.indexOf(to, start + from.length);
    ok(start >= 0 && end > start, `${from} … ${to}`);
    return panel.slice(start, end);
  };

  it("用 lineCompare 带 run 一条接一条量每条线；点开时先看 measureOnOpen（刚加完就量）", () => {
    match(panel, /lineCompare\(\{ computerId: computer\.id, run: follow\.run \}\)/);
    match(panel, /followRun\("compare"/);
    match(panel, /measureOnOpen\(next, Date\.now\(\), asked\)/);
    match(panel, /if \(asked\) onAskTaken\(\);/);
  });;

  it("每条线那一句跟着这一次的事件：lineFactOf(地址, 上次的, 这一次的)，在量时最后一行说在量", () => {
    match(panel, /const fact = lineFactOf\(row\.address, last, run\);/);
    match(panel, /\{measuring \? t\.cloud\.cards\.busy\.lines : \(advice \?\? ""\)\}/);
  });;

  it("开着时跟着 onLineSwitched，只收这台的", () => {
    match(panel, /onLineSwitched\(\(event\) => \{\s*const next = live \? switchedViewOf\(event, computer\.id\) : null;\s*if \(next !== null\) setView\(next\);\s*\}\)/);
  });

  it("走这条 / 换回去 / 删掉 / 加上各走各的 IPC", () => {
    for (const call of ["lineChoose", "lineBack", "lineRemove", "lineAdd"]) ok(panel.includes(`remoteSetup\n      .${call}`), call);
  });

  it("行尾按 row.action：换回去调 lineBack，走这条调 lineChoose，两样在量的时候都按不下", () => {
    match(panel, /const blocked = lineActionBlocked\(busy, measuring\);/);
    match(panel, /row\.action === "back" \? \(\s*<button type="button" className="pv-btn line" disabled=\{blocked\} onClick=\{back\}>/);
    match(panel, /<button type="button" className="pv-btn line" disabled=\{blocked\} onClick=\{\(\) => choose\(row\.address\)\}>/);
  });;

  it("删掉：只在 row.remove 的行有 ⋯；⋯ 里先说后果，确认之后才 lineRemove（同侧栏移除共享工作区的菜单二段式）", () => {
    match(panel, /\(row\.remove \? \(\s*<Menu\s*items=\{menuOf\(row\.address\)\}/);
    const menu = between("const menuOf = (address: string): MenuItem[] =>", "return (");
    match(menu, /asking === address\s*\?\s*\[\s*\{ id: "ask", label: removeAskOf\([^\n]*, computer\.name, words\), fact: true \}/);
    match(menu, /\{ id: "cancel", label: words\.removeKeep, icon: "x", keepOpen: true, onSelect: \(\) => setAsking\(null\) \}/);
    match(menu, /\{ id: "confirm", label: words\.removeConfirm, icon: "trash-2", danger: true, disabled: busy !== null, onSelect: \(\) => remove\(address\) \}/);
    match(menu, /keepOpen: true, onSelect: \(\) => setAsking\(address\) \}\]/);
    strictEqual(panel.split(/\bremove\(/).length - 1, 1, "lineRemove 只从确认那一下走");
    ok(!panel.includes("danger-solid"));
  });;

  it("「加线路」的两种加法都看 listed.add；加上之后重量", () => {
    match(panel, /adding === "address" && listed\?\.add\.address === true && <AddAddress/);
    match(panel, /adding === "relay" && listed\?\.add\.relay === true && props\.probe !== undefined && props\.probe\.reachable/);
    match(panel, /const addButtons = listed === null \? null : addButtonsOf\(listed\.add, adding !== null, false\);/);
    match(panel, /\.\.\.\(addButtons\?\.address === true \? \[\{ id: "address", label: words\.addAddress/);
    match(panel, /\.\.\.\(addButtons\?\.relay === true \? \[\{ id: "relay", label: words\.addRelay/);
    match(panel, /\{addItems\.length > 0 && \(\s*<Menu/);
    match(between("const added = (next: LinesView): void => {", "};"), /measure\(\);/);
  });;

  it("地址框：打开时光标就在里面（不滚动）；回车用 isFieldSubmitKey，输入法确认那一下不算", () => {
    match(panel, /fieldRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
    match(panel, /if \(isFieldSubmitKey\(event, "enter"\)\) add\(\);/);
    ok(!panel.includes('event.key === "Enter"'));
  });

  it("设置页把真的身份传进来，量完正在用的那条跟到卡头", () => {
    match(settings, /<LinesPanel computer=\{computer\} computers=\{props\.settings\.computers\} probe=\{probe\} viewer=\{view\.viewer\} onInUse=\{props\.onInUse\} onMeasuring=\{props\.onMeasuring\} asked=\{asked\} onAskTaken=\{takeAsk\} \/>/);
    match(settings, /onInUse=\{setMeasured\}\s*onMeasuring=\{setComparing\}/);
    match(settings, /const result = props\.measured \?\? check\.done;/);
  });;

  it("旧的三张卡与线路说明页不再出现", () => {
    ok(!settings.includes("RouteSetup"));
    match(settings, /<LinesPanel /);
  });
});

function result(ssh: string, kind: LineKind, medianMs: number | null, failed = 0): LineCheckDone {
  const lost = medianMs === null ? 10 : failed;
  return {
    ssh,
    kind,
    measuredAt: NOW,
    outcome: "measured",
    readyMs: 300,
    sent: 10,
    failed: lost,
    timesMs: Array.from({ length: 10 }, () => medianMs),
    medianMs,
    slowestMs: medianMs,
    end: "complete",
    tailscale: null,
    verdict: lineVerdict({ kind, sent: 10, failed: lost, medianMs, slowestMs: medianMs, tailscale: null }),
  };
}

const down = (ssh: string, kind: LineKind = "direct"): LineCheckDone => ({ ssh, kind, measuredAt: NOW, outcome: "unreachable", reason: "timeout", detail: "" });

describe("「线路」里那一句建议：留着还是换", () => {
  const rows = zh.cloud.rows;
  const m = zh.cloud.line;
  const direct = "dev@192.168.1.20";
  const ts = "dev@lab-pc.example.ts.net";
  const relay = "dev@relay.example.net:2224";

  it("正在用的能用、别的档位都不比它好：就行（同一档里别的快几毫秒也不叫人换）", () => {
    strictEqual(panelAdviceOf([result(direct, "direct", 51), result(ts, "tailscale", 51), result("dev@10.0.0.7", "direct", 51)], direct, rows, m), "正在用的直连就行：51 毫秒，10 次都通。");
    strictEqual(panelAdviceOf([result(direct, "direct", 90), result(ts, "tailscale", 24)], direct, rows, m), "正在用的直连就行：90 毫秒，10 次都通。");
    strictEqual(panelAdviceOf([result(ts, "tailscale", 51), result(direct, "direct", 51)], ts, en.cloud.rows, en.cloud.line), "The Tailscale line in use is fine: 51 ms, all 10 got through.");
  });

  it("有档位更好的：说更好的那条（档位里按 rankLines 挑），带上正在用的那条多少毫秒", () => {
    strictEqual(panelAdviceOf([result(relay, "relay", 243), result(ts, "tailscale", 24), result(direct, "direct", 60)], relay, rows, m), "Tailscale 更好：24 毫秒，10 次都通；正在用的中转站 243 毫秒。");
    strictEqual(panelAdviceOf([result(relay, "relay", 150), result(direct, "direct", 60)], relay, rows, m), "直连更好：60 毫秒，10 次都通；正在用的中转站 150 毫秒。");
  });

  it("正在用的连不上、别的能用：说走哪条", () => {
    strictEqual(panelAdviceOf([down("dev@gpu-lab"), result(relay, "relay", 166)], "dev@gpu-lab", rows, m), "正在用的直连连不上；走中转站：166 毫秒，10 次都通。");
    strictEqual(panelAdviceOf([result("dev@gpu-lab", "direct", null), result(relay, "relay", 166)], "dev@gpu-lab", rows, m), "正在用的直连连不上；走中转站：166 毫秒，10 次都通。");
    strictEqual(panelAdviceOf([down("dev@gpu-lab"), result(relay, "relay", 166), result(ts, "tailscale", 40)], "dev@gpu-lab", rows, m), "正在用的直连连不上；走 Tailscale：40 毫秒，10 次都通。");
  });

  it("档位比的是好 / 能用 / 慢 / 不稳的先后：不稳的比慢的差", () => {
    strictEqual(panelAdviceOf([result(direct, "direct", 300), result(relay, "relay", 260, 2)], direct, rows, m), "正在用的直连就行：300 毫秒，10 次都通。这条路慢，改走中转站可能会快一些。");
    strictEqual(panelAdviceOf([result(direct, "direct", 60, 2), result(relay, "relay", 260)], direct, rows, m), "中转站更好：260 毫秒，10 次都通；正在用的直连 60 毫秒。");
  });

  it("正在用的慢或不稳、又没有更好的：就行，后面接上办法", () => {
    strictEqual(panelAdviceOf([result(direct, "direct", 300)], direct, rows, m), "正在用的直连就行：300 毫秒，10 次都通。这条路慢，改走中转站可能会快一些。");
    strictEqual(panelAdviceOf([result(direct, "direct", 60, 3)], direct, rows, m), "正在用的直连就行：60 毫秒，丢 3 次。这条路很不稳，改走中转站可能会稳一些。");
    strictEqual(panelAdviceOf([result(direct, "direct", 60, 3), result(ts, "tailscale", 70, 4)], direct, rows, m), "正在用的直连就行：60 毫秒，丢 3 次。这条路很不稳，改走中转站可能会稳一些。");
  });

  it("一条都不能用：没量成；没结果：不说", () => {
    strictEqual(panelAdviceOf([down(direct), down(ts, "tailscale")], direct, rows, m), "一条都没量成。");
    strictEqual(panelAdviceOf([], direct, rows, m), null);
  });

  it("正在用的那条不在结果里、或不知道正在用哪条：照加电脑时的说法", () => {
    const results = [result(direct, "direct", 51), result(ts, "tailscale", 24)];
    strictEqual(panelAdviceOf(results, "dev@elsewhere", rows, m), adviceOf(results, null, rows, m));
    strictEqual(panelAdviceOf(results, null, rows, m), adviceOf(results, null, rows, m));
  });

  it("地址写法不同也认得正在用的那条", () => {
    strictEqual(panelAdviceOf([result(direct, "direct", 51), result(ts, "tailscale", 51)], "dev@192.168.1.20:22", rows, m), "正在用的直连就行：51 毫秒，10 次都通。");
  });

  it("摆上次的结果与刚量完的说同一句：先后不同也一样", () => {
    const view = viewOf(
      [entry(ts, { last: result(ts, "tailscale", 24) }, "tailscale"), entry(relay, { last: result(relay, "relay", 243), inUse: true }, "relay"), entry(direct, { last: result(direct, "direct", 60), recorded: false })],
    );
    const cached = lastResultsOf(view, direct);
    ok(cached !== null);
    const live = [result(direct, "direct", 60), result(ts, "tailscale", 24), result(relay, "relay", 243)];
    strictEqual(panelAdviceOf(cached, view.inUse, rows, m), panelAdviceOf(live, view.inUse, rows, m));
    strictEqual(panelAdviceOf(cached, view.inUse, rows, m), "Tailscale 更好：24 毫秒，10 次都通；正在用的中转站 243 毫秒。");
  });
});

describe("中文句子里的空格", () => {
  const badSpace = /\s[：，。；？！、）」]|[（：，。；？！、「]\s|[\u4e00-\u9fff]\s[\u4e00-\u9fff]/;
  const missingSpace = /[A-Za-z0-9][\u4e00-\u9fff]|[\u4e00-\u9fff][A-Za-z0-9]/;
  const rows = zh.cloud.rows;
  const m = zh.cloud.line;
  const kinds: LineKind[] = ["direct", "tailscale", "relay"];
  const sentences: string[] = [];
  for (const used of kinds) {
    for (const other of kinds) {
      if (used === other) continue;
      const a = `dev@${used}.example.net`;
      const b = `dev@${other}.example.net`;
      sentences.push(
        panelAdviceOf([result(a, used, 51), result(b, other, 51)], a, rows, m) ?? "",
        panelAdviceOf([result(a, used, 243), result(b, other, 24)], a, rows, m) ?? "",
        panelAdviceOf([down(a, used), result(b, other, 166)], a, rows, m) ?? "",
        adviceOf([result(a, used, 51)], null, rows, m) ?? "",
        adviceOf([result(a, used, 24), result(b, other, 51)], null, rows, m) ?? "",
        adviceOf([result(a, used, 300)], null, rows, m) ?? "",
        adviceOf([result(a, used, 60, 3)], null, rows, m) ?? "",
        adviceOf([result(a, used, 60, 2), result(b, other, 70, 4)], a, rows, m) ?? "",
        panelAdviceOf([result(a, used, 300)], a, rows, m) ?? "",
        panelAdviceOf([result(a, used, 60, 3), result(b, other, 70, 4)], a, rows, m) ?? "",
      );
      const view = viewOf([entry(a, { recorded: false }, used), entry(b, { inUse: true }, other)]);
      const name = (address: string): string => lineNameOf(view, address, (kind) => m.kind[kind]);
      for (const by of ["best", "person", "failover"] as const) {
        sentences.push(switchLineOf(viewOf(view.lines, { lastSwitch: switched(a, b, by), previous: a }), name, zh.cloud.lines) ?? "");
      }
    }
  }

  it("办法接在句号后面：中文不空格，英文空一格（加电脑时与「线路」里的同一条）", () => {
    const remedies = sentences.filter((one) => one.includes("中转站可能会"));
    ok(remedies.length >= 6, String(remedies.length));
    for (const one of remedies) match(one, /。这条路/);
    const slowEn = adviceOf([result("dev@a.example.net", "direct", 300)], null, en.cloud.rows, en.cloud.line) ?? "";
    ok(slowEn.endsWith(`. ${en.cloud.line.remedy.slow}`), slowEn);
    const stayEn = panelAdviceOf([result("dev@a.example.net", "direct", 60, 3)], "dev@a.example.net", en.cloud.rows, en.cloud.line) ?? "";
    ok(stayEn.endsWith(`. ${en.cloud.line.remedy.severe}`), stayEn);
  });

  it("全角标点两边、两个汉字之间都没有空格；拉丁字母与汉字之间有", () => {
    for (const sentence of sentences) {
      ok(sentence !== "", "每一种都说了话");
      ok(!badSpace.test(sentence), sentence);
      ok(!missingSpace.test(sentence), sentence);
    }
    ok(sentences.includes("走 Tailscale：51 毫秒，10 次都通。") || sentences.some((one) => one.startsWith("走 Tailscale：")));
    ok(sentences.some((one) => one.includes("换到了中转站 dev@relay.example.net。")));
    ok(sentences.some((one) => one.startsWith("直连 dev@direct.example.net 连不上，")));
    ok(sentences.some((one) => one.startsWith("正在用的 Tailscale 就行：")));
    ok(sentences.some((one) => one.startsWith("Tailscale 更好：")));
    ok(sentences.some((one) => one.startsWith("正在用的 Tailscale 连不上；")));
    ok(sentences.some((one) => one.includes("从 Tailscale dev@tailscale.example.net 换到了")));
  });
});

describe("终端与列表同一个先后；删了一条之后终端怎么画", () => {
  const home = "dev@192.168.1.20";
  const lines = (): LineView[] => [
    entry("dev@10.0.0.7", { last: result("dev@10.0.0.7", "direct", 51) }),
    entry("dev@lab-pc.example.ts.net", { last: result("dev@lab-pc.example.ts.net", "tailscale", 51) }, "tailscale"),
    entry(home, { recorded: false, inUse: true, last: result(home, "direct", 51) }),
  ];

  it("加这台时走的那条在前，其余按记着的先后，新加的在最后；列表、上次的结果都是这个先后", () => {
    const view = viewOf(lines());
    const order = [home, "dev@10.0.0.7", "dev@lab-pc.example.ts.net"];
    deepStrictEqual(
      orderedLinesOf(view, home).map((line) => line.line.address),
      order,
    );
    deepStrictEqual(
      lineRowsOf(view, "manager", home, true).rows.map((row) => row.address),
      order,
    );
    deepStrictEqual(
      lastResultsOf(view, home)?.map((one) => one.ssh),
      order,
    );
  });

  it("加这台时走的那条也记在互联电脑上（写法不同）：照样在前", () => {
    const view = viewOf([entry("dev@b"), entry("dev@192.168.1.20:22", { inUse: true })]);
    deepStrictEqual(
      orderedLinesOf(view, home).map((line) => line.line.address),
      ["dev@192.168.1.20:22", "dev@b"],
    );
  });

  it("加中转站之后照样找到刚加的那条（互联电脑上记着的最后一条），先后不影响", () => {
    const view = viewOf([...lines().slice(0, 2), entry("dev@relay.example.net:2230", {}, "relay"), lines()[2] as LineView]);
    deepStrictEqual(relayTrialOf({ ok: true, view }), { outcome: "match", address: "dev@relay.example.net:2230" });
  });

  it("删了一条：剩下的都量过就照上次的结果重画（删掉的那条不在里面）；有一条没量过就量", () => {
    const left = viewOf(lines().filter((line) => line.line.address !== "dev@10.0.0.7"));
    deepStrictEqual(redrawOf(left, home), { measure: false, results: [result(home, "direct", 51), result("dev@lab-pc.example.ts.net", "tailscale", 51)] });
    const unmeasured = viewOf([entry("dev@lab-pc.example.ts.net"), entry(home, { recorded: false, inUse: true, last: result(home, "direct", 51) })]);
    deepStrictEqual(redrawOf(unmeasured, home), { measure: true });
  });

  it("在问删不删、或正在加的时候，末尾两个加的按钮不画；问完了回来", () => {
    const add = { address: true, relay: true };
    deepStrictEqual(addButtonsOf(add, false, false), add);
    deepStrictEqual(addButtonsOf(add, false, true), { address: false, relay: false });
    deepStrictEqual(addButtonsOf(add, true, false), { address: false, relay: false });
    deepStrictEqual(addButtonsOf({ address: true, relay: false }, false, false), { address: true, relay: false });
  });

  it("删掉、走这条之后从剩下的结果重画并重算那一句（读源码）", () => {
    const panel = readSource(new URL("./LinesPanel.tsx", import.meta.url));
    match(panel, /if \(result\.ok\) \{\s*setView\(result\.view\);\s*const redraw = redrawOf\(result\.view, computer\.ssh\);\s*if \(redraw\.measure\) measure\(\);\s*else show\(redraw\.results, result\.view\);/);
    match(panel, /setAdvice\(panelAdviceOf\(results, next\.inUse, t\.cloud\.rows, m\)\);/);
    match(panel, /setAdvice\(panelAdviceOf\(order, next\?\.inUse \?\? null, t\.cloud\.rows, m\)\);/);
    match(panel, /const last = lastResultsOf\(next, computer\.ssh\);/);
  });

  it("走这条、换回去成了：终端照上次的结果重画，那一句跟着新的正在用的那条（读源码）", () => {
    const panel = readSource(new URL("./LinesPanel.tsx", import.meta.url));
    const start = panel.indexOf("const chosen = (result: LineChooseResult): void => {");
    const end = panel.indexOf("const choose = (address: string): void => {");
    ok(start >= 0 && end > start);
    const chosen = panel.slice(start, end);
    match(chosen, /if \(result\.ok\) \{\s*setView\(result\.view\);\s*setNote\(null\);\s*const redraw = redrawOf\(result\.view, computer\.ssh\);\s*if \(!redraw\.measure\) show\(redraw\.results, result\.view\);/);
    match(panel, /\.lineChoose\(\{ computerId: computer\.id, address \}\)\s*\.then\(chosen\)/);
    match(panel, /\.lineBack\(\{ computerId: computer\.id \}\)\s*\.then\(chosen\)/);
  });
});

describe("「再量一次」", () => {
  const settings = readSource(new URL("./CloudSettings.tsx", import.meta.url));
  const home = "dev@192.168.1.20";
  const fresh = (): LinesView => viewOf([entry(home, { recorded: false, inUse: true, last: { ...result(home, "direct", 51), measuredAt: NOW - 60_000 } }), entry("dev@10.0.0.7", { last: { ...result("dev@10.0.0.7", "direct", 60), measuredAt: NOW - 60_000 } })]);

  it("点开时：点过就量，哪怕每条都是一分钟前量的；没点过、都新：摆上次的；有一条没量过或旧了：量", () => {
    strictEqual(measureOnOpen(fresh(), NOW, true), true);
    strictEqual(measureOnOpen(fresh(), NOW, false), false);
    strictEqual(measureOnOpen(viewOf([entry(home, { inUse: true })]), NOW, false), true);
    strictEqual(measureOnOpen(fresh(), NOW + LINE_COMPARE_FRESH_MS, false), true);
  });

  it("在量的时候点不了：每条一起量的、行头那条单量的都算；不在量就能点", () => {
    strictEqual(remeasureEnabled(false, false), true);
    strictEqual(remeasureEnabled(true, false), false);
    strictEqual(remeasureEnabled(false, true), false);
  });

  it("接线：最后一行常驻（成员、管理员都有，不看身份），在量时点不了，点了就量每一条", () => {
    const panel = readSource(new URL("./LinesPanel.tsx", import.meta.url));
    const last = panel.slice(panel.indexOf('data-row="advice"'), panel.indexOf("</ul>", panel.indexOf('data-row="advice"')));
    ok(last.includes("data-remeasure"));
    ok(last.includes("disabled={!remeasureEnabled(measuring, false) || busy !== null} onClick={measure}"));
    ok(!last.includes("viewer ===") && !last.includes("role ==="));
    ok(settings.includes("const takeAsk = useCallback(() => setAsked(false), []);"));
  });

  it("每条线右边那句的词：不稳就说不稳（不再说慢），和卡头那一句同一个词；丢了才说丢了几次", () => {
    const at = (r: LineCheckDone): string => lineFactText(lineFactOf(r.ssh, r, null), zh.cloud.line, zh.cloud.lines);
    ok(at(result("dev@a.example.net", "direct", 60, 3)).endsWith("不稳"));
    ok(at(result("dev@a.example.net", "direct", 60, 3)).includes("丢 3 次"));
    strictEqual(at(result("dev@a.example.net", "direct", 320)), "320 毫秒 · 慢");
  });
});
