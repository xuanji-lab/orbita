import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { linkedSubCardOf, linkedSubToolOn, parseLinkedSubInfo, parseRunnerSub, type RunnerSub } from "./linked-sub.ts";

const PARENT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const CHILD = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

const subWith = (state: string): unknown => ({ python: "/usr/bin/python3", helper: "/h/.orbita-shared/helper-x.py", agents: [{ id: "claude-code", state, models: [] }], earlier: [] });

describe("子会话的约定", () => {
  test("执行器有没有这件工具：没转交（老助手）没有；装着（不论登录）有；没装没有", () => {
    assert.equal(linkedSubToolOn(null), false);
    assert.equal(linkedSubToolOn(undefined), false);
    for (const state of ["usable", "not-signed-in", "unknown"]) assert.equal(linkedSubToolOn(parseRunnerSub(subWith(state))), true, state);
    assert.equal(linkedSubToolOn(parseRunnerSub(subWith("not-installed"))), false);
    assert.equal(linkedSubToolOn(parseRunnerSub({ ...(subWith("usable") as object), agents: [] })), false);
  });

  test("经助手转手的那一笔不可信：路径要绝对、智能体与型号只认白名单形状", () => {
    assert.equal(parseRunnerSub({ python: "python3", helper: "/h", agents: [] }), null);
    assert.equal(parseRunnerSub({ python: "/p", helper: "/h" }), null);
    const parsed = parseRunnerSub({
      python: "/p",
      helper: "/h",
      agents: [
        { id: "claude-code", state: "usable", path: "claude", configDir: "/c", models: [{ id: "opus", levels: ["high", "x y"], isDefault: true }, { id: "bad id", levels: [] }] },
        { id: "claude-code", state: "unknown", models: [] },
        { id: "codex", state: "usable", models: [] },
      ],
      earlier: [{ sessionId: CHILD, agent: "claude-code", title: "t", state: "done", text: "x".repeat(5000) }, { sessionId: "nope", agent: "claude-code", state: "done" }],
    }) as RunnerSub;
    assert.deepEqual(parsed.agents, [{ id: "claude-code", state: "usable", configDir: "/c", models: [{ id: "opus", levels: ["high"], isDefault: true }] }]);
    assert.equal(parsed.earlier.length, 1);
    assert.equal(parsed.earlier[0]?.text?.length, 4000);
  });

  test("列表里子会话那一笔、工具结果里那张卡：形状不对就不是子会话", () => {
    assert.deepEqual(parseLinkedSubInfo({ parent: PARENT, agent: "claude-code", model: "opus", effort: "high", state: "failed", lastLine: "x" }), {
      parent: PARENT,
      agent: "claude-code",
      model: "opus",
      effort: "high",
      state: "failed",
      lastLine: "x",
    });
    assert.equal(parseLinkedSubInfo({ parent: PARENT, agent: "claude-code", state: "waiting" }), null);
    assert.equal(parseLinkedSubInfo({ parent: "x", agent: "claude-code", state: "done" }), null);
    assert.equal(parseLinkedSubInfo(undefined), null);
    assert.deepEqual(linkedSubCardOf({ linkedSub: { sessionId: CHILD, agent: "claude-code", state: "stopped" } }), { sessionId: CHILD, agent: "claude-code", state: "stopped" });
    assert.equal(linkedSubCardOf({ handoff: {} }), null);
  });
});
