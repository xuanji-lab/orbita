import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RemoteWorkspace } from "../../shared/remote-sessions.ts";
import { realHandoffCloud } from "./cloud.ts";

const REF = { host: "gpubox", dir: "/srv/shared/paper", sessionId: "11111111-2222-4333-8444-555555555555" };

describe("realHandoffCloud", () => {
  it("每一步先确保快照（listing）再调对话区服务；发话带 byAgent、模型与思考档原样；停 / 问带 ref 与回合 id", async () => {
    const log: string[] = [];
    const calls: unknown[] = [];
    const workspaces: RemoteWorkspace[] = [];
    const cloud = realHandoffCloud({
      listing: () => {
        log.push("listing");
        return Promise.resolve({ workspaces });
      },
      chat: {
        send: (args) => {
          log.push("send");
          calls.push(args);
          return Promise.resolve({ started: true, turnId: "0123456789ab" });
        },
        stop: (args) => {
          log.push("stop");
          calls.push(args);
          return Promise.resolve({ stopped: true });
        },
        turnOutcome: (ref, turnId) => {
          log.push("outcome");
          calls.push({ ref, turnId });
          return Promise.resolve({ state: "running" });
        },
      },
    });
    assert.equal(cloud.fixture, false);
    assert.equal(await cloud.workspaces(), workspaces);
    await cloud.send(REF, { isNew: true, text: "简报", model: "opus", effort: "high" });
    await cloud.send(REF, { isNew: false, text: "续" });
    await cloud.stop(REF, "0123456789ab");
    await cloud.outcome(REF, "0123456789ab");
    assert.deepEqual(log, ["listing", "listing", "send", "listing", "send", "listing", "stop", "listing", "outcome"]);
    assert.deepEqual(calls, [
      { ...REF, isNew: true, text: "简报", model: "opus", effort: "high", byAgent: true },
      { ...REF, isNew: false, text: "续", byAgent: true },
      { ...REF, turnId: "0123456789ab" },
      { ref: REF, turnId: "0123456789ab" },
    ]);
  });

  it("没配互联电脑：workspaces 回 null", async () => {
    const cloud = realHandoffCloud({
      listing: () => Promise.resolve(null),
      chat: { send: () => Promise.reject(new Error("x")), stop: () => Promise.reject(new Error("x")), turnOutcome: () => Promise.reject(new Error("x")) },
    });
    assert.equal(await cloud.workspaces(), null);
  });
});
