import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { HandoffAction, HandoffCard, HandoffOutcome } from "../shared/handoff.ts";
import { createHandoffTools, HANDOFF_TOOL_NAMES } from "./handoff-tools.ts";
import { RequestBroker } from "./request-broker.ts";

const card: HandoffCard = {
  handoffId: "00000000-0000-4000-8000-000000000001",
  title: "跑消融实验",
  host: "gpubox",
  dir: "/srv/shared/paper",
  workspaceName: "论文",
  sessionId: "11111111-2222-4333-8444-555555555555",
  state: "running",
};

function harness(outcome: HandoffOutcome) {
  const requests: ({ sessionId: string } & HandoffAction)[] = [];
  const broker: RequestBroker = new RequestBroker((event) => {
    const { type: _type, requestId, ...rest } = event as { type: string; requestId: string; sessionId: string } & HandoffAction;
    requests.push(rest);
    setImmediate(() => broker.resolve(requestId, outcome));
  });
  const tools = createHandoffTools(broker, "S");
  const byName = (name: string) => {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, name);
    return tool;
  };
  return { requests, byName, tools };
}

const noSignal = undefined as never;
const call = (tool: ReturnType<ReturnType<typeof harness>["byName"]>, params: Record<string, unknown>) =>
  tool.execute("call-1", params as never, noSignal, undefined, undefined as never);

describe("交接工具", () => {
  test("三个工具，名单与 HANDOFF_TOOL_NAMES 一致；说明里有自足简报、不轮询、续用 reply_subsession、至多 3 条", () => {
    const { tools, byName } = harness({ ok: true, text: "", card: null });
    assert.deepEqual(tools.map((tool) => tool.name), [...HANDOFF_TOOL_NAMES]);
    const description = byName("handoff_to_cloud").description;
    for (const needle of ["self-contained", "do not poll", "reply_subsession", "At most 3", "cannot see this conversation"]) {
      assert.ok(description.includes(needle), needle);
    }
  });

  test("起：入参原样带给主进程（可选项不给就不带），回执的文字给模型、卡进 details", async () => {
    const { requests, byName } = harness({ ok: true, text: "Handed off.", card });
    const result = await call(byName("handoff_to_cloud"), { workspace: "论文", title: "跑消融实验", brief: "跑三组", effort: "high", model: " " });
    assert.deepEqual(requests, [{ sessionId: "S", action: "start", workspace: "论文", title: "跑消融实验", brief: "跑三组", effort: "high" }]);
    assert.deepEqual(result.content, [{ type: "text", text: "Handed off." }]);
    assert.deepEqual(result.details, { handoff: card });
  });

  test("runner 原样带；说明用两句讲谁来跑，只在用户点名时设 runner，不许让 worker 再装列着的命令行智能体", async () => {
    const { requests, byName } = harness({ ok: true, text: "Handed off.", card });
    await call(byName("handoff_to_cloud"), { workspace: "论文", title: "t", brief: "b", runner: "claude-code", model: "sonnet" });
    assert.deepEqual(requests, [{ sessionId: "S", action: "start", workspace: "论文", title: "t", brief: "b", model: "sonnet", runner: "claude-code" }]);
    const tool = byName("handoff_to_cloud");
    assert.ok(
      tool.description.includes(
        "Who runs it: the one the user named (runner); else, when a model is named, the user's own model service that has it, otherwise Claude Code on that computer with that model. " +
          "With no model named, the user's own model service on this session's model first, else Claude Code on that computer.",
      ),
    );
    assert.ok(tool.description.includes("Never ask the worker to install a command-line agent that linked_computers already lists"));
    const runner = (tool.parameters as unknown as { properties: Record<string, { enum?: string[]; description: string }> }).properties["runner"];
    assert.deepEqual(runner?.enum, ["claude-code", "own"]);
    assert.match(runner?.description ?? "", /only when the user named who must run it/);
  });

  test("拒绝（主进程回 ok false）变成工具错误，不是崩溃；缺必填项当场报", async () => {
    const { byName, requests } = harness({ ok: false, error: "This session already has 3 unfinished hand-offs" });
    await assert.rejects(call(byName("handoff_to_cloud"), { workspace: "论文", title: "t", brief: "b" }), /already has 3/);
    await assert.rejects(call(byName("handoff_to_cloud"), { workspace: "论文", title: "t" }), /"brief" is required/);
    assert.equal(requests.length, 1);
  });

  test("查 / 停带交接 id", async () => {
    const { byName, requests } = harness({ ok: true, text: "State: finished.", card: { ...card, state: "done" } });
    await call(byName("check_handoff"), { handoffId: card.handoffId });
    await call(byName("stop_handoff"), { handoffId: card.handoffId });
    assert.deepEqual(requests, [
      { sessionId: "S", action: "status", handoffId: card.handoffId },
      { sessionId: "S", action: "stop", handoffId: card.handoffId },
    ]);
  });
});
