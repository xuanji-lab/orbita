import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import { en } from "../../messages-en.ts";
import { linkedSubRowState, linkedSubSecondLine } from "../chat/sub-sessions-rows.ts";
import { orbitaKnownModelIds } from "../settings/agent-model-names.ts";
import { linkedSubsOf, linkedSubTargetOf, linkedSubWho } from "./linked-sub-rows.ts";

const ME = "me-id";
const PARENT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const OTHER = "cccccccc-3333-4333-8333-cccccccccccc";

function row(id: string, patch: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  return { host: "gpubox", dir: "/w", id, title: id, author: { id: ME, name: "Me" }, state: "running", lastActiveAt: 1, ...patch };
}

function workspace(sessions: RemoteSessionSummary[], dir = "/w"): RemoteWorkspace {
  return { id: "ws", host: "gpubox", dir, name: "W", me: ME, connection: { status: "online", syncedAt: 1 }, sessions, notes: { items: [], truncated: false, people: [] } };
}

const sub = (id: string, state: "running" | "done" | "failed" | "stopped", parent = PARENT, author = { id: ME, name: "Me" }): RemoteSessionSummary =>
  row(id, { byAgent: true, author, sub: { parent, agent: "claude-code", model: "opus", state } });

describe("互联电脑会话的子会话那一栏", () => {
  const snapshot: RemoteSnapshot = {
    workspaces: [
      workspace([sub("elsewhere", "done")], "/other"),
      workspace([row(PARENT), sub("s1", "running"), sub("s2", "done"), sub("s3", "failed"), sub("s4", "stopped", PARENT, { id: "sam", name: "Sam" }), sub("x", "done", OTHER)]),
    ],
  };
  const parent = { host: "gpubox", dir: "/w", sessionId: PARENT };

  it("只列这条会话的、同一个工作区里的（同一台电脑上别的工作区不算）；每条带打开它的目标（队友开的那条只读）", () => {
    const rows = linkedSubsOf(snapshot, parent);
    deepStrictEqual(rows.map((each) => [each.id, each.sub.state]), [["s1", "running"], ["s2", "done"], ["s3", "failed"], ["s4", "stopped"]]);
    strictEqual(rows[0]?.target.sessionId, "s1");
    strictEqual(rows[0]?.target.notMine, undefined);
    deepStrictEqual(rows[3]?.target.notMine, { kind: "person", name: "Sam" });
  });

  it("没开互联电脑会话、快照没到：一条都没有", () => {
    deepStrictEqual(linkedSubsOf(snapshot, null), []);
    deepStrictEqual(linkedSubsOf("loading", parent), []);
    deepStrictEqual(linkedSubsOf(null, parent), []);
  });

  it("工具结果里的卡按 id 找到那条；不是子会话的 id 不算", () => {
    strictEqual(linkedSubTargetOf(snapshot, "s2")?.sessionId, "s2");
    strictEqual(linkedSubTargetOf(snapshot, PARENT), null);
    strictEqual(linkedSubTargetOf("loading", "s2"), null);
  });

  it("每一行：状态原样四种；第一行标哪个智能体、哪个型号；第二行按状态说", () => {
    const known = orbitaKnownModelIds([]);
    strictEqual(linkedSubWho({ agent: "claude-code", model: "opus" }, [], known), "Claude Code · Claude Opus 5.5", "the alias gets Orbita's name, as in the model picker");
    strictEqual(linkedSubWho({ agent: "claude-code", model: "mystery-1" }, [], known), "Claude Code · mystery-1", "an unknown id stays as reported");
    strictEqual(linkedSubWho({ agent: "claude-code" }, [], known), "Claude Code");
    strictEqual(linkedSubWho({ agent: "claude-code", model: "default" }, [], known), "Claude Code");
    for (const state of ["running", "done", "failed", "stopped"] as const) strictEqual(linkedSubRowState({ state }), state);
    const who = "Claude Code · opus";
    strictEqual(linkedSubSecondLine({ state: "running" }, who, en).text, "Claude Code · opus is working");
    deepStrictEqual(linkedSubSecondLine({ state: "done", lastLine: "All 37 done" }, who, en), { text: "All 37 done", lead: null, since: null, mono: false, tone: "quiet" });
    strictEqual(linkedSubSecondLine({ state: "failed", lastLine: "Credit balance is too low" }, who, en).text, "Credit balance is too low");
    deepStrictEqual(linkedSubSecondLine({ state: "failed" }, who, en), { text: "Claude Code · opus failed", lead: null, since: null, mono: false, tone: "danger" });
    strictEqual(linkedSubSecondLine({ state: "stopped" }, who, en).text, "Stopped");
  });
});
