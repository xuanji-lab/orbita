import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  LINE_CHECK_BUDGET_MS,
  LINE_ECHO_COUNT,
  LINE_ECHO_TIMEOUT_MS,
  LINE_GOOD_MS,
  LINE_OK_MS,
  LINE_READY_TIMEOUT_MS,
  LINE_SEVERE_FAILURES,
  canonicalHost,
  classifyLine,
  isJoinLineArgs,
  isLineCheckArgs,
  isLineCompareArgs,
  isLineInvitationArgs,
  isTailscaleHost,
  lineVerdict,
  medianMs,
  parseIPv6,
  rankLines,
  summarizeEchoes,
  type LineCheckDone,
  type LineKind,
  type LineVerdictInput,
} from "./remote-line.ts";

describe("线路的种类（L1）", () => {
  test("100.64.0.0/10 的边界", () => {
    assert.equal(isTailscaleHost("100.63.255.255"), false);
    assert.equal(isTailscaleHost("100.64.0.0"), true);
    assert.equal(isTailscaleHost("100.100.1.2"), true);
    assert.equal(isTailscaleHost("100.127.255.255"), true);
    assert.equal(isTailscaleHost("100.128.0.0"), false);
    assert.equal(isTailscaleHost("101.64.0.1"), false);
    assert.equal(isTailscaleHost("99.64.0.1"), false);
    assert.equal(isTailscaleHost("100.64.0.256"), false);
    // 前导零不当 IPv4
    assert.equal(isTailscaleHost("100.064.0.1"), false);
  });

  test("fd7a:115c:a1e0::/48", () => {
    assert.equal(isTailscaleHost("fd7a:115c:a1e0::1"), true);
    assert.equal(isTailscaleHost("FD7A:115C:A1E0:ab12:4843:cd96:6258:b240"), true);
    assert.equal(isTailscaleHost("fd7a:115c:a1e0:0:0:0:0:1"), true);
    assert.equal(isTailscaleHost("fd7a:115c:a1e1::1"), false);
    assert.equal(isTailscaleHost("fd7a:115d:a1e0::1"), false);
    assert.equal(isTailscaleHost("fd7b:115c:a1e0::1"), false);
    assert.equal(isTailscaleHost("::1"), false);
    assert.equal(isTailscaleHost("fd7a:115c::"), false);
  });

  test(".ts.net 的名字：不分大小写，结尾的点也认；只有 .ts.net 本身不算", () => {
    assert.equal(isTailscaleHost("studio.example.ts.net"), true);
    assert.equal(isTailscaleHost("Studio.Example.TS.NET"), true);
    assert.equal(isTailscaleHost("studio.example.ts.net."), true);
    assert.equal(isTailscaleHost("ts.net"), false);
    assert.equal(isTailscaleHost(".ts.net"), false);
    assert.equal(isTailscaleHost("studio.ts.network"), false);
    assert.equal(isTailscaleHost("studio-ts.net"), false);
  });

  test("user@host:port 的写法；中转站只在调用方说是、地址又不是 Tailscale 时", () => {
    assert.equal(classifyLine("dev@100.64.0.10", false), "tailscale");
    assert.equal(classifyLine("dev@100.64.0.10:2201", false), "tailscale");
    assert.equal(classifyLine("100.127.0.1", false), "tailscale");
    assert.equal(classifyLine("dev@studio.example.ts.net:22", false), "tailscale");
    assert.equal(classifyLine("fd7a:115c:a1e0::5", false), "tailscale");
    assert.equal(classifyLine("dev@studio.example.ts.net", true), "tailscale");
    assert.equal(classifyLine("alex@relay.example.net:2222", true), "relay");
    assert.equal(classifyLine("alex@relay.example.net:2222", false), "direct");
    assert.equal(classifyLine("dev@100.128.0.1", false), "direct");
    assert.equal(classifyLine("dev@labbox", false), "direct");
    assert.equal(classifyLine("dev@host:0", false), null);
    assert.equal(classifyLine("-oProxyCommand=x", false), null);
    assert.equal(classifyLine("", true), null);
  });

  test("IPv6 解析与比较口径", () => {
    assert.deepEqual(parseIPv6("::1"), [0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(parseIPv6("fd7a:115c:a1e0::"), [0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 0]);
    assert.deepEqual(parseIPv6("::ffff:100.64.0.1"), [0, 0, 0, 0, 0, 0xffff, 0x6440, 0x0001]);
    assert.equal(parseIPv6("1::2::3"), null);
    assert.equal(parseIPv6("1:2:3:4:5:6:7:8:9"), null);
    assert.equal(parseIPv6("1:2:3:4:5:6:7"), null);
    assert.equal(parseIPv6("labbox"), null);
    assert.equal(canonicalHost("FD7A:115C:A1E0:0:0:0:0:1"), canonicalHost("fd7a:115c:a1e0::1"));
    assert.equal(canonicalHost("Studio.Example.ts.net."), "studio.example.ts.net");
  });
});

describe("结论（L4）", () => {
  const base: LineVerdictInput = { kind: "direct", sent: 10, failed: 0, medianMs: 50, slowestMs: 80, tailscale: null };
  const v = (patch: Partial<LineVerdictInput>): ReturnType<typeof lineVerdict> => lineVerdict({ ...base, ...patch });

  test("门槛只在一处，数值是用户定的", () => {
    assert.equal(LINE_GOOD_MS, 100);
    assert.equal(LINE_OK_MS, 200);
    assert.equal(LINE_ECHO_TIMEOUT_MS, 2000);
    assert.equal(LINE_ECHO_COUNT, 10);
    assert.equal(LINE_SEVERE_FAILURES, 3);
    assert.equal(LINE_CHECK_BUDGET_MS, 30_000);
    assert.ok(LINE_READY_TIMEOUT_MS + LINE_ECHO_COUNT * LINE_ECHO_TIMEOUT_MS <= LINE_CHECK_BUDGET_MS);
  });

  test("中位数的边界：100 / 101 / 200 / 201", () => {
    assert.equal(v({ medianMs: 100 }).band, "good");
    assert.equal(v({ medianMs: 100.5 }).band, "ok");
    assert.equal(v({ medianMs: 101 }).band, "ok");
    assert.equal(v({ medianMs: 200 }).band, "ok");
    assert.equal(v({ medianMs: 201 }).band, "slow");
    assert.equal(v({ medianMs: 0 }).band, "good");
  });

  test("丢了的次数：0 / 1 / 2 / 3；丢了压过延迟", () => {
    assert.deepEqual(v({ failed: 0 }), { band: "good", severe: false, cause: null, suggestions: [] });
    assert.deepEqual(v({ failed: 1 }), { band: "unstable", severe: false, cause: null, suggestions: ["use-relay"] });
    assert.deepEqual(v({ failed: 2, medianMs: 20 }), { band: "unstable", severe: false, cause: null, suggestions: ["use-relay"] });
    assert.deepEqual(v({ failed: 3 }), { band: "unstable", severe: true, cause: null, suggestions: ["use-relay"] });
    assert.equal(v({ failed: 4, medianMs: 500 }).band, "unstable");
    assert.deepEqual(v({ failed: 10, medianMs: null, slowestMs: null }), { band: "unstable", severe: true, cause: null, suggestions: ["use-relay"] });
  });

  test("直连：慢的建议走中转站，good / ok 不给建议", () => {
    assert.deepEqual(v({ medianMs: 250 }), { band: "slow", severe: false, cause: null, suggestions: ["use-relay"] });
    assert.deepEqual(v({ medianMs: 150 }).suggestions, []);
  });

  test("中转站线路：慢或不稳都没有可换的，不给建议", () => {
    assert.deepEqual(v({ kind: "relay", medianMs: 400 }), { band: "slow", severe: false, cause: null, suggestions: [] });
    assert.deepEqual(v({ kind: "relay", failed: 4 }), { band: "unstable", severe: true, cause: null, suggestions: [] });
    assert.deepEqual(v({ kind: "relay", medianMs: 30 }), { band: "good", severe: false, cause: null, suggestions: [] });
  });

  test("Tailscale 走了它的中转：不是 good 就记原因；慢 / 不稳给两条建议，ok 不给", () => {
    const relayed = { kind: "tailscale" as const, tailscale: { path: "relayed" as const, via: "derp" as const, region: "fra" } };
    assert.deepEqual(v({ ...relayed, medianMs: 260 }), { band: "slow", severe: false, cause: "tailscale-relayed", suggestions: ["try-another-network", "use-relay"] });
    assert.deepEqual(v({ ...relayed, failed: 2 }), { band: "unstable", severe: false, cause: "tailscale-relayed", suggestions: ["try-another-network", "use-relay"] });
    assert.deepEqual(v({ ...relayed, medianMs: 150 }), { band: "ok", severe: false, cause: "tailscale-relayed", suggestions: [] });
    assert.deepEqual(v({ ...relayed, medianMs: 90 }), { band: "good", severe: false, cause: null, suggestions: [] });
  });

  test("Tailscale 直连或看不出：没有原因，慢了同直连", () => {
    assert.deepEqual(v({ kind: "tailscale", tailscale: { path: "direct" }, medianMs: 300 }), { band: "slow", severe: false, cause: null, suggestions: ["use-relay"] });
    assert.deepEqual(v({ kind: "tailscale", tailscale: { path: "unknown" }, medianMs: 300 }).cause, null);
    // 非 Tailscale 线路即便传了 relayed 也不算这个原因
    assert.equal(v({ kind: "direct", tailscale: { path: "relayed", via: "derp", region: null }, medianMs: 300 }).cause, null);
  });
});

describe("十次的账", () => {
  test("中位数：奇数取中间，偶数取中间两个的平均，空是 null", () => {
    assert.equal(medianMs([]), null);
    assert.equal(medianMs([30]), 30);
    assert.equal(medianMs([50, 10, 30]), 30);
    assert.equal(medianMs([40, 10, 30, 20]), 25);
    assert.equal(medianMs([100, 101]), 100.5);
  });

  test("丢了的数、中位数与最慢只算回来了的", () => {
    assert.deepEqual(summarizeEchoes([10, null, 30, 20, null, 40, 50, 60, 70, 80]), { failed: 2, medianMs: 45, slowestMs: 80 });
    assert.deepEqual(summarizeEchoes(new Array<null>(10).fill(null)), { failed: 10, medianMs: null, slowestMs: null });
    assert.deepEqual(summarizeEchoes([5, 5, 5, 5, 5, 5, 5, 5, 5, 900]), { failed: 0, medianMs: 5, slowestMs: 900 });
  });
});

describe("几条线路排先后", () => {
  const measured = (ssh: string, failed: number, median: number | null, kind: LineKind = "direct"): LineCheckDone => ({
    outcome: "measured",
    ssh,
    kind,
    measuredAt: 1_000,
    readyMs: 300,
    sent: 10,
    failed,
    timesMs: [],
    medianMs: median,
    slowestMs: median,
    end: "complete",
    tailscale: null,
    verdict: lineVerdict({ kind, sent: 10, failed, medianMs: median, slowestMs: median, tailscale: null }),
  });
  const unreachable = (ssh: string): LineCheckDone => ({ outcome: "unreachable", ssh, kind: "direct", measuredAt: 1_000, reason: "timeout", detail: "" });
  const order = (lines: LineCheckDone[]): string[] => rankLines(lines).map((line) => line.ssh);

  test("丢得少的在前，哪怕慢得多", () => {
    assert.deepEqual(order([measured("a", 1, 20), measured("b", 0, 180)]), ["b", "a"]);
    assert.deepEqual(order([measured("a", 3, 20), measured("b", 2, 900), measured("c", 0, 400)]), ["c", "b", "a"]);
  });

  test("丢得一样多比中位数，小的在前", () => {
    assert.deepEqual(order([measured("a", 0, 150), measured("b", 0, 40), measured("c", 0, 90)]), ["b", "c", "a"]);
    assert.deepEqual(order([measured("a", 2, 60), measured("b", 2, 59.5)]), ["b", "a"]);
  });

  test("连不上、没回声、停下了的排最后，哪怕排在前面传进来；一次都没回来的量过的线路仍在它们前面", () => {
    const noEcho: LineCheckDone = { outcome: "no-echo", ssh: "n", kind: "direct", measuredAt: 1_000, detail: "python3: not found" };
    const cancelled: LineCheckDone = { outcome: "cancelled", ssh: "x", kind: "relay", measuredAt: 1_000 };
    assert.deepEqual(order([unreachable("u"), noEcho, measured("all-lost", 10, null), cancelled, measured("ok", 0, 120)]), ["ok", "all-lost", "u", "n", "x"]);
  });

  test("一样的保持传进来的先后（两种顺序都试）", () => {
    assert.deepEqual(order([measured("first", 1, 80), measured("second", 1, 80)]), ["first", "second"]);
    assert.deepEqual(order([measured("second", 1, 80), measured("first", 1, 80)]), ["second", "first"]);
    assert.deepEqual(order([measured("z", 10, null), measured("a", 10, null)]), ["z", "a"]);
    assert.deepEqual(order([unreachable("z"), unreachable("a")]), ["z", "a"]);
  });

  test("名次从 1 起连续；每条带着自己的结论；不改传进来的数组", () => {
    const input = [measured("slow", 0, 300), measured("relay", 0, 90, "relay"), unreachable("dead"), measured("lossy", 4, 50)];
    const snapshot = input.map((line) => line.ssh);
    const ranked = rankLines(input);
    assert.deepEqual(ranked.map((line) => [line.ssh, line.rank]), [["relay", 1], ["slow", 2], ["lossy", 3], ["dead", 4]]);
    assert.deepEqual(input.map((line) => line.ssh), snapshot);
    const bands = ranked.map((line) => (line.outcome === "measured" ? `${line.verdict.band}${line.verdict.severe ? "!" : ""}` : line.outcome));
    assert.deepEqual(bands, ["good", "slow", "unstable!", "unreachable"]);
    assert.deepEqual(rankLines([]), []);
  });
});

describe("IPC 入参", () => {
  test("按 id 或按地址，恰好一个", () => {
    assert.equal(isLineCheckArgs({ computerId: "gpubox" }), true);
    assert.equal(isLineCheckArgs({ ssh: "dev@labbox" }), true);
    assert.equal(isLineCheckArgs({ ssh: "dev@labbox:2201", relay: true }), true);
    assert.equal(isLineCheckArgs({ ssh: "dev@labbox", relay: "yes" }), false);
    assert.equal(isLineCheckArgs({ computerId: "gpubox", ssh: "dev@labbox" }), false);
    assert.equal(isLineCheckArgs({}), false);
    assert.equal(isLineCheckArgs({ ssh: "dev@host;rm" }), false);
    assert.equal(isLineCheckArgs({ computerId: "../x" }), false);
    assert.equal(isLineCheckArgs(null), false);
    assert.equal(isLineCompareArgs({ computerId: "mac-mini" }), true);
    assert.equal(isLineCompareArgs({ ssh: "dev@labbox" }), false);
  });
});

describe("进度名、加入时走的那条（V0）", () => {
  const fp = `SHA256:${"A".repeat(43)}`;
  const lines = [
    { kind: "direct", ssh: "dev@labbox" },
    { kind: "tailscale", ssh: "dev@labbox.example.ts.net" },
  ];

  test("体检、对比、邀请都可以带一个合格的进度名；不合格的整个入参不收", () => {
    assert.equal(isLineCheckArgs({ computerId: "gpubox", run: "r-1" }), true);
    assert.equal(isLineCheckArgs({ ssh: "dev@labbox", run: "r_2" }), true);
    assert.equal(isLineCompareArgs({ computerId: "gpubox", run: "abc" }), true);
    assert.equal(isLineInvitationArgs({ lines, fingerprints: [fp], run: "abc" }), true);
    for (const run of ["", "a b", "x".repeat(65), 1, null]) {
      assert.equal(isLineCheckArgs({ computerId: "gpubox", run }), false, JSON.stringify(run));
      assert.equal(isLineCompareArgs({ computerId: "gpubox", run }), false, JSON.stringify(run));
      assert.equal(isLineInvitationArgs({ lines, fingerprints: [fp], run }), false, JSON.stringify(run));
    }
  });

  test("邀请的 joinedOver 必须是邀请里的一条（同一个地址的口径）", () => {
    assert.equal(isLineInvitationArgs({ lines, fingerprints: [fp], joinedOver: "dev@labbox.example.ts.net" }), true);
    assert.equal(isLineInvitationArgs({ lines, fingerprints: [fp], joinedOver: "dev@labbox:22" }), true);
    assert.equal(isLineInvitationArgs({ lines, fingerprints: [fp], joinedOver: "dev@elsewhere" }), false);
    assert.equal(isLineInvitationArgs({ lines, fingerprints: [fp], joinedOver: 3 }), false);
  });

  test("加入时找线路的入参：1–8 条合格的线路、至多 16 个规范的指纹", () => {
    assert.equal(isJoinLineArgs({ lines, fingerprints: [fp] }), true);
    assert.equal(isJoinLineArgs({ lines, fingerprints: [] }), true);
    assert.equal(isJoinLineArgs({ lines, fingerprints: [fp], run: "join-1" }), true);
    for (const bad of [
      { lines: [], fingerprints: [fp] },
      { lines: Array.from({ length: 9 }, () => lines[0]), fingerprints: [fp] },
      { lines: [{ kind: "x", ssh: "dev@labbox" }], fingerprints: [fp] },
      { lines, fingerprints: ["SHA256:short"] },
      { lines, fingerprints: Array.from({ length: 17 }, () => fp) },
      { lines },
      { lines, fingerprints: [fp], run: "has space" },
      { lines, fingerprints: [fp], run: 7 },
      null,
    ]) {
      assert.equal(isJoinLineArgs(bad), false, JSON.stringify(bad));
    }
  });
});
