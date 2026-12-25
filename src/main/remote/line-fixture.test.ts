import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { LineCheckDone } from "../../shared/remote-line.ts";
import { RemoteSetupFixture } from "./fixture.ts";
import { FIXTURE_LINE_DELAY_MS, FIXTURE_LINES, fixtureLineResult, fixtureMeasure } from "./line-fixture.ts";
import { LineCheckService, lineTarget } from "./line-service.ts";

function resultOf(ssh: string, relay = false): LineCheckDone {
  const target = lineTarget(ssh, relay);
  if (target === null) throw new Error(`bad address ${ssh}`);
  return fixtureLineResult(target, 1);
}

/** 地址 → 种类 / 结果 / 档位（! = severe）/ 原因 / 建议 / 中位数 / 丢了几次 */
const TABLE: [string, boolean, string][] = [
  ["dev@labbox", false, "direct measured good - - 40 0"],
  ["dev@nuc.lan", false, "direct measured ok - - 150.5 0"],
  ["dev@slowlink", false, "direct measured slow - use-relay 320 0"],
  ["dev@deadlink", false, "direct unreachable:timeout"],
  ["dev@gpu-lab", false, "direct unreachable:timeout"],
  ["dev@studio.example.ts.net", false, "tailscale measured slow tailscale-relayed try-another-network,use-relay 259 0"],
  ["dev@100.64.0.10", false, "tailscale measured good - - 24 0"],
  ["dev@studio", false, "direct measured unstable - use-relay 67 2"],
  ["alex@mac-mini", false, "direct measured unstable! - use-relay 99 4"],
  ["alex@relay.example.net:2222", true, "relay measured ok - - 180 0"],
  ["admin@nas.local", false, "direct no-echo"],
  ["dev@somewhere-new", false, "direct measured good - - 50.5 0"],
];

function describeResult(result: LineCheckDone): string {
  if (result.outcome === "unreachable") return `${result.kind} unreachable:${result.reason}`;
  if (result.outcome !== "measured") return `${result.kind} ${result.outcome}`;
  const v = result.verdict;
  return [
    result.kind,
    "measured",
    `${v.band}${v.severe ? "!" : ""}`,
    v.cause ?? "-",
    v.suggestions.length === 0 ? "-" : v.suggestions.join(","),
    String(result.medianMs),
    String(result.failed),
  ].join(" ");
}

describe("fixture 里的体检（L7）", () => {
  test("照表给：每个地址的种类、档位、原因、建议、中位数、丢了几次", () => {
    for (const [ssh, relay, expected] of TABLE) assert.equal(describeResult(resultOf(ssh, relay)), expected, ssh);
  });

  test("表里每个档位、每个原因、中转站线路、连不上都有", () => {
    const results = FIXTURE_LINES.map(([ssh]) => resultOf(ssh, ssh.includes("relay.")));
    const measured = results.filter((r): r is Extract<LineCheckDone, { outcome: "measured" }> => r.outcome === "measured");
    assert.deepEqual([...new Set(measured.map((r) => r.verdict.band))].sort(), ["good", "ok", "slow", "unstable"]);
    assert.ok(measured.some((r) => r.verdict.severe));
    assert.ok(measured.some((r) => r.verdict.band === "unstable" && !r.verdict.severe && r.failed === 2));
    assert.ok(measured.some((r) => r.verdict.severe && r.failed === 4));
    assert.ok(measured.some((r) => r.verdict.cause === "tailscale-relayed"));
    assert.ok(measured.some((r) => r.kind === "tailscale" && r.tailscale?.path === "direct" && r.verdict.band === "good"));
    assert.ok(measured.some((r) => r.kind === "relay"));
    assert.ok(results.some((r) => r.outcome === "unreachable"));
    assert.ok(measured.every((r) => r.timesMs.length === 10 && r.sent === 10));
  });

  test("停一秒左右才给（界面看得见「正在量」），能停", async (t) => {
    assert.ok(FIXTURE_LINE_DELAY_MS >= 500 && FIXTURE_LINE_DELAY_MS <= 2000);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const target = lineTarget("dev@labbox", false);
    assert.ok(target !== null);
    let done: LineCheckDone | null = null;
    void fixtureMeasure()(target, new AbortController().signal).then((r) => (done = r));
    t.mock.timers.tick(FIXTURE_LINE_DELAY_MS - 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(done, null);
    t.mock.timers.tick(1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(done !== null && (done as LineCheckDone).outcome, "measured");
    const controller = new AbortController();
    let cancelled: LineCheckDone | null = null;
    void fixtureMeasure()(target, controller.signal).then((r) => (cancelled = r));
    controller.abort();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelled !== null && (cancelled as LineCheckDone).outcome, "cancelled", "a cancelled fixture check must settle at once");
  });

  test("fixture 的电脑按 id 比：studio 的 Tailscale 地址（慢、0 丢）排在本地址（2 丢）前；mac-mini 的中转站排在前", async () => {
    const setup = new RemoteSetupFixture("full", "full");
    const service = new LineCheckService({
      computer: (id) => {
        const found = setup.get().computers.find((computer) => computer.id === id);
        return Promise.resolve(found === undefined ? null : { ssh: found.ssh, route: found.roster?.route ?? null });
      },
      measure: fixtureMeasure(0),
    });
    const summary = async (id: string): Promise<string[]> => {
      const result = await service.compare({ computerId: id });
      if (result.outcome !== "compared") throw new Error(result.detail);
      return result.lines.map((line) => `${String(line.rank)} ${line.ssh} ${line.outcome === "measured" ? line.verdict.band : line.outcome}`);
    };
    assert.deepEqual(await summary("studio"), ["1 dev@studio.example.ts.net slow", "2 dev@studio unstable"]);
    assert.deepEqual(await summary("mac-mini"), ["1 alex@relay.example.net:2222 ok", "2 alex@mac-mini unstable"]);
    assert.deepEqual(await summary("gpubox"), ["1 dev@100.64.0.10 good"]);
  });
});
