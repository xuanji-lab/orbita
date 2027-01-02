import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import { linkedClaudeCodeOf, realHandoffCloud } from "./cloud.ts";

const LISTED = { kind: "listed" as const, turns: [{ turnId: "0123456789ab", notStarted: null, requestId: null }], attempts: [], windowAge: null, exhaustive: true, requestIds: true };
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
        turnStarts: (ref) => {
          log.push("ledger");
          calls.push({ ref });
          return Promise.resolve(LISTED);
        },
      },
      probe: () => Promise.resolve(null),
    });
    assert.equal(cloud.fixture, false);
    assert.equal(await cloud.workspaces(), workspaces);
    await cloud.send(REF, { isNew: true, text: "简报", model: "opus", effort: "high" });
    await cloud.send(REF, { isNew: false, text: "续" });
    await cloud.send(REF, { isNew: true, text: "我的服务", agent: CHOICE });
    await cloud.stop(REF, "0123456789ab");
    await cloud.outcome(REF, "0123456789ab");
    assert.deepEqual(await cloud.startedTurns(REF), LISTED);
    assert.deepEqual(log, ["listing", "listing", "send", "listing", "send", "listing", "send", "listing", "stop", "listing", "outcome", "listing", "ledger"]);
    assert.deepEqual(calls, [
      { ...REF, isNew: true, text: "简报", model: "opus", effort: "high", byAgent: true },
      { ...REF, isNew: false, text: "续", byAgent: true },
      { ...REF, isNew: true, text: "我的服务", agent: CHOICE, byAgent: true },
      { ...REF, turnId: "0123456789ab" },
      { ref: REF, turnId: "0123456789ab" },
      { ref: REF },
    ]);
  });

  it("没配互联电脑：workspaces 回 null", async () => {
    const cloud = realHandoffCloud({
      listing: () => Promise.resolve(null),
      chat: { send: () => Promise.reject(new Error("x")), stop: () => Promise.reject(new Error("x")), turnOutcome: () => Promise.reject(new Error("x")), turnStarts: () => Promise.reject(new Error("x")) },
      probe: () => Promise.resolve(null),
    });
    assert.equal(await cloud.workspaces(), null);
    assert.equal(await cloud.claudeCode("gpubox"), null);
  });

  it("claudeCode：按名字探那台，口径同选模型菜单；连不上不下结论", async () => {
    const asked: string[] = [];
    const probes = new Map<string, CloudProbe>([
      ["ok", reachable({})],
      ["unknown-login", reachable({ loginDir: null, loginDirs: [] })],
      ["none", reachable({ claudePath: null })],
      ["expired", reachable({ loginDir: { dir: "/home/dev/.claude", state: "expired", expiresAt: 1 } })],
      ["bare", reachable({ python3: false })],
      ["down", { reachable: false, reason: "timeout", detail: "ssh: connect timed out" }],
    ]);
    const cloud = realHandoffCloud({
      listing: () => Promise.resolve(null),
      chat: { send: () => Promise.reject(new Error("x")), stop: () => Promise.reject(new Error("x")), turnOutcome: () => Promise.reject(new Error("x")), turnStarts: () => Promise.reject(new Error("x")) },
      probe: (host) => {
        asked.push(host);
        return Promise.resolve(probes.get(host) ?? null);
      },
    });
    assert.equal(await cloud.claudeCode("ok"), "usable");
    assert.equal(await cloud.claudeCode("unknown-login"), "usable");
    assert.equal(await cloud.claudeCode("none"), "missing");
    assert.equal(await cloud.claudeCode("expired"), "missing");
    assert.equal(await cloud.claudeCode("bare"), "no-python3");
    assert.equal(await cloud.claudeCode("down"), null);
    assert.equal(await cloud.claudeCode("gone"), null);
    assert.deepEqual(asked, ["ok", "unknown-login", "none", "expired", "bare", "down", "gone"]);
    assert.equal(linkedClaudeCodeOf(null), null);
  });
  it("改过名的电脑：旧名字按快照里的 renamed 换成现在的名字，别的原样", async () => {
    const cloud = realHandoffCloud({
      listing: () => Promise.resolve({ workspaces: [], renamed: { "old-box": "lab" } }),
      chat: {
        send: () => Promise.resolve({ started: true, turnId: "0123456789ab" }),
        stop: () => Promise.resolve({ stopped: true }),
        turnOutcome: () => Promise.resolve({ state: "running" }),
        turnStarts: () => Promise.resolve({ kind: "unreachable", detail: "x" }),
      },
      probe: () => Promise.resolve(null),
    });
    assert.equal(await cloud.currentHost("old-box"), "lab");
    assert.equal(await cloud.currentHost("gpubox"), "gpubox");
  });
});

const CHOICE = { providerId: "deepseek", modelId: "deepseek-chat", thinkingLevel: "medium" as const };

function reachable(patch: Partial<Extract<CloudProbe, { reachable: true }>>): CloudProbe {
  return {
    reachable: true,
    me: null,
    people: [],
    home: "/home/dev",
    claudePath: "/home/dev/.local/bin/claude",
    python3: true,
    os: "linux",
    loginDirs: [{ dir: "/home/dev/.claude", state: "usable", expiresAt: null }],
    loginDir: { dir: "/home/dev/.claude", state: "usable", expiresAt: null },
    ...patch,
  };
}
