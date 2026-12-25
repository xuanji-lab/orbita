import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { CloudLineReport } from "../../shared/remote-setup.ts";
import { LINE_REPORT_INTERVAL_MS, LineReporter, type LineReportOutcome } from "./line-report.ts";

const LINE: CloudLineReport = { kind: "direct", medianMs: 40, lost: 0, at: 1 };

function reporter(outcomes: (LineReportOutcome | "reject" | "hang")[] = []): { reporter: LineReporter; sent: string[]; clock: { now: number } } {
  const sent: string[] = [];
  const clock = { now: 1_000_000 };
  const send = (computerId: string): Promise<LineReportOutcome> => {
    sent.push(computerId);
    const next = outcomes.shift() ?? "sent";
    if (next === "reject") return Promise.reject(new Error("broken"));
    if (next === "hang") return new Promise(() => undefined);
    return Promise.resolve(next);
  };
  return { reporter: new LineReporter({ send, now: () => clock.now }), sent, clock };
}

describe("报线路：有上限、不排队", () => {
  test("同一台、同一条线路：几分钟里只报一次；过了才再报", async () => {
    const { reporter: r, sent, clock } = reporter();
    await r.report("c1", "dev@labbox", LINE);
    await r.report("c1", "dev@labbox", LINE);
    clock.now += LINE_REPORT_INTERVAL_MS - 1;
    await r.report("c1", "dev@labbox:22", LINE);
    assert.deepEqual(sent, ["c1"]);
    clock.now += 1;
    await r.report("c1", "dev@labbox", LINE);
    assert.deepEqual(sent, ["c1", "c1"]);
  });

  test("正在用的线路换了：马上报；别的电脑各算各的", async () => {
    const { reporter: r, sent } = reporter();
    await r.report("c1", "dev@labbox", LINE);
    await r.report("c1", "dev@labbox.example.ts.net", { ...LINE, kind: "tailscale" });
    await r.report("c2", "dev@gpu-lab", LINE);
    assert.deepEqual(sent, ["c1", "c1", "c2"]);
  });

  test("失败的丢掉：不重试、不排队，下一次照常按间隔", async () => {
    const { reporter: r, sent, clock } = reporter(["failed", "reject"]);
    await r.report("c1", "dev@labbox", LINE);
    await r.report("c1", "dev@labbox", LINE);
    assert.deepEqual(sent, ["c1"]);
    clock.now += LINE_REPORT_INTERVAL_MS;
    await r.report("c1", "dev@labbox", LINE);
    clock.now += LINE_REPORT_INTERVAL_MS;
    await r.report("c1", "dev@labbox", LINE);
    assert.deepEqual(sent, ["c1", "c1", "c1"]);
  });

  test("正在报时又来一次（哪怕换了线路）：丢掉，不攒着", async () => {
    const { reporter: r, sent } = reporter(["hang"]);
    void r.report("c1", "dev@labbox", LINE);
    await r.report("c1", "dev@labbox.example.ts.net", LINE);
    await r.report("c1", "dev@relay.example.net:2223", LINE);
    assert.deepEqual(sent, ["c1"]);
  });

  test("那边的助手太旧（unsupported）：这次运行里不再报，换了线路也不报，不报错", async () => {
    const { reporter: r, sent, clock } = reporter(["unsupported"]);
    await r.report("c1", "dev@labbox", LINE);
    clock.now += 10 * LINE_REPORT_INTERVAL_MS;
    await r.report("c1", "dev@labbox", LINE);
    await r.report("c1", "dev@labbox.example.ts.net", LINE);
    await r.report("c2", "dev@gpu-lab", LINE);
    assert.deepEqual(sent, ["c1", "c2"]);
  });
});
