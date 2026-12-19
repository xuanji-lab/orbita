/**
 * computer_status 的事实组装（P0-2）：只装事实，off 时不报桥版本与空闲计时。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildStatusFacts } from "./status-facts.ts";

const CAPS = {
  gui: true,
  realPointer: true,
  screenshot: true,
  windows: true,
  uia: true,
  evidence: "value" as const,
  cdp: true,
  sandboxFiles: true,
  desktopScope: "shared" as const,
  snapshot: "none" as const,
};

describe("buildStatusFacts", () => {
  test("running：带桥版本、能力、租约、空闲剩余", () => {
    const facts = buildStatusFacts({
      status: { state: "running", startedAt: 1, bridgeVersion: "0.19.0" },
      backend: "wsb",
      runningBackend: "wsb",
      capabilities: CAPS,
      lease: { sessionId: "s1", title: "T", heldMs: 1234 },
      idleStopAt: 61_000,
      probeReady: true,
      now: 1_000,
    });
    assert.equal(facts.running, true);
    assert.equal(facts.bridgeVersion, "0.19.0");
    assert.equal(facts.idleStopInMs, 60_000);
    assert.deepEqual(facts.lease, { sessionId: "s1", title: "T", heldMs: 1234 });
    assert.equal(facts.capabilities?.uia, true);
  });

  test("off：不报桥版本 / 能力 / 空闲计时", () => {
    const facts = buildStatusFacts({
      status: { state: "off" },
      backend: "isolation-session",
      runningBackend: null,
      capabilities: null,
      lease: null,
      idleStopAt: 50_000,
      probeReady: null,
      now: 1_000,
    });
    assert.equal(facts.running, false);
    assert.equal(facts.bridgeVersion, null);
    assert.equal(facts.capabilities, null);
    assert.equal(facts.idleStopInMs, null);
    assert.equal(facts.lease, null);
    assert.equal(facts.isolationTier, null);
  });

  test("正在跑的后端映射当前档位：wsb→l2 / isolation-session→l2b / qemu→l3", () => {
    const base = {
      status: { state: "running" as const, startedAt: 1, bridgeVersion: "0.19.0" },
      capabilities: CAPS,
      lease: null,
      idleStopAt: null,
      probeReady: null,
      now: 1_000,
    };
    for (const [runningBackend, tier] of [
      ["wsb", "l2"],
      ["isolation-session", "l2b"],
      ["qemu", "l3"],
    ] as const) {
      const facts = buildStatusFacts({ ...base, backend: runningBackend, runningBackend });
      assert.equal(facts.isolationTier, tier, runningBackend);
    }
  });

  test("没有运行后端（off / starting / stopping / error）时档位为 null，不编造能力", () => {
    for (const state of ["off", "starting", "stopping", "error"] as const) {
      const facts = buildStatusFacts({
        status:
          state === "off"
            ? { state }
            : state === "error"
              ? { state, error: { code: "unknown" as const } }
              : { state, startedAt: 1 },
        backend: "wsb",
        runningBackend: null,
        capabilities: null,
        lease: null,
        idleStopAt: null,
        probeReady: null,
        now: 1_000,
      });
      assert.equal(facts.isolationTier, null, state);
    }
  });
});
