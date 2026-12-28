import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { LinkedSubAgent, RunnerSub } from "../shared/linked-sub.ts";
import { createLinkedSubTools, linkedSubResultIsError, subRequestOf, type SubStarter, type SubStartRequest, type SubTurnState } from "./linked-sub-tools.ts";

const CHILD = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

const claude = (state: LinkedSubAgent["state"]): LinkedSubAgent => ({
  id: "claude-code",
  state,
  path: "/opt/bin/claude",
  models: [
    { id: "default", levels: ["low", "high"], isDefault: true },
    { id: "opus", levels: ["low", "medium", "high"], isDefault: false },
    { id: "haiku", levels: [], isDefault: false },
  ],
});

const subOf = (state: LinkedSubAgent["state"]): RunnerSub => ({ python: "/usr/bin/python3", helper: "/h/helper.py", agents: [claude(state)], earlier: [] });

interface FakeStarter extends SubStarter {
  started: SubStartRequest[];
  stopped: string[];
}

function fakeStarter(turns: SubTurnState[]): FakeStarter {
  const started: SubStartRequest[] = [];
  const stopped: string[] = [];
  let polled = 0;
  return {
    started,
    stopped,
    start: async (request) => {
      started.push(request);
      return { ok: true, sessionId: CHILD, turnId: "0123456789ab" };
    },
    state: async () => turns[Math.min(polled++, turns.length - 1)] ?? { done: false },
    stop: async (sessionId) => {
      stopped.push(sessionId);
    },
  };
}

async function run(sub: RunnerSub, starter: SubStarter, params: Record<string, unknown>, signal?: AbortSignal) {
  const [tool] = createLinkedSubTools({ sub, starter, pollMs: 5 });
  assert.ok(tool !== undefined);
  return tool.execute("call_1", params as never, signal, undefined, undefined as never);
}

const textOf = (result: { content: { type: string; text?: string }[] }): string => result.content.map((part) => part.text ?? "").join("");

describe("linked_subsession：交给那台电脑上的命令行智能体", () => {
  test("登录不能用 / 说不准：当场拒、说清为什么并指去设置，什么都不起", async () => {
    for (const [state, why] of [
      ["not-signed-in", /sign-in on this computer is not usable/],
      ["unknown", /does not know whether Claude Code is installed and signed in/],
      ["not-installed", /not installed for this account/],
    ] as const) {
      const starter = fakeStarter([{ done: true, state: "done", text: "不该有" }]);
      assert.throws(() => subRequestOf(subOf(state), { task: "做点事" }), why);
      await assert.rejects(run(subOf(state), starter, { task: "做点事" }), (error: Error) => why.test(error.message) && /Settings › Interconnect/.test(error.message) && /do not install it or sign in yourself/.test(error.message));
      assert.equal(starter.started.length, 0, state);
    }
  });

  test("型号只认那边报的；思考档只认那个型号有的；默认型号不传（用那边自己的默认）", () => {
    const sub = subOf("usable");
    assert.throws(() => subRequestOf(sub, { task: "t", model: "gpt-5" }), /offers these models: default, opus, haiku/);
    assert.throws(() => subRequestOf(sub, { task: "t", model: "opus", thinking: "max" }), /must be one of: low, medium, high/);
    assert.throws(() => subRequestOf(sub, { task: "t", model: "haiku", thinking: "low" }), /takes no thinking level/);
    assert.throws(() => subRequestOf(sub, { task: " " }), /"task" is required/);
    assert.throws(() => subRequestOf(sub, { task: "t", agent: "codex" }), /"agent" must be one of: claude-code/);
    const plain = subRequestOf(sub, { task: "t", thinking: "high" });
    assert.equal(plain.model, undefined);
    assert.equal(plain.effort, "high");
    assert.deepEqual(subRequestOf(sub, { task: "t", model: "opus", continue: CHILD }), { agent: sub.agents[0], task: "t", model: "opus", continueId: CHILD });
  });

  test("等到它这一轮结束：最后的回答就是工具结果；失败、被停都按出错交回并带原因", async () => {
    const done = await run(subOf("usable"), fakeStarter([{ done: false }, { done: true, state: "done", text: "README 翻好了" }]), { task: "翻 README", model: "opus" });
    assert.match(textOf(done), /^Sub-session bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb \(Claude Code, opus\) finished\. Its final answer:\n\nREADME 翻好了$/);
    assert.deepEqual(done.details, { linkedSub: { sessionId: CHILD, agent: "claude-code", model: "opus", state: "done" } });
    assert.equal(linkedSubResultIsError(done.details), false);
    const failed = await run(subOf("usable"), fakeStarter([{ done: true, state: "failed", text: "Credit balance is too low" }]), { task: "t" });
    assert.match(textOf(failed), /failed: Credit balance is too low/);
    assert.equal(linkedSubResultIsError(failed.details), true);
    const stopped = await run(subOf("usable"), fakeStarter([{ done: true, state: "stopped", text: "" }]), { task: "t" });
    assert.match(textOf(stopped), /was stopped before it finished/);
    assert.equal(linkedSubResultIsError(stopped.details), true);
    assert.equal(linkedSubResultIsError({ other: 1 }), false);
  });

  test("助手拒了（例如已有十条在跑）：原因原样作为失败交回", async () => {
    const starter: SubStarter = {
      start: async () => ({ ok: false, reason: "10 sub-sessions of this session are already running (the team shares one subscription); wait until one ends, then try again" }),
      state: async () => ({ done: false }),
      stop: async () => undefined,
    };
    await assert.rejects(run(subOf("usable"), starter, { task: "t" }), /10 sub-sessions of this session are already running/);
  });

  test("工具说明告诉模型同时至多十条在跑", () => {
    const [tool] = createLinkedSubTools({ sub: subOf("usable"), starter: fakeStarter([]), pollMs: 5 });
    assert.match(tool?.description ?? "", /At most 10 sub-sessions of this session run at once; a further one is refused\./);
  });

  test("发起这一轮被停：停掉它在等的那条子会话，交回 stopped", async () => {
    const starter = fakeStarter([{ done: false }]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const result = await run(subOf("usable"), starter, { task: "t" }, controller.signal);
    assert.deepEqual(starter.stopped, [CHILD]);
    assert.deepEqual(result.details, { linkedSub: { sessionId: CHILD, agent: "claude-code", state: "stopped" } });
    assert.match(textOf(result), /The user stopped this session's turn, so the sub-session was stopped too/);
  });
});
