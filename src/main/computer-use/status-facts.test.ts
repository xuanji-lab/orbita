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
  });
});
