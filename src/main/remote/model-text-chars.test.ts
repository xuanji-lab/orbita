/**
 * 给模型看的字只有一张表（src/shared/name-chars.ts）：表里的每个字逐个塞进每个拼字的地方，拼出来的字里一个不剩，
 * 塞进去的那句也没有自己另起一行。拼字的地方即 5.2 的清单：子会话的结果与之前的名单、交接与选执行器、
 * read_others 的目录（在 read-others.test.ts）、交接的报告（在 handoff/service.test.ts）、互联电脑的目录与报错、引用、
 * 自动化、子会话通道、子智能体
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationCardView, AutomationToolOutcome } from "../../shared/automation.ts";
import type { DelegateOutcome } from "../../shared/agent-ipc.ts";
import type { LinkedSubAgent, RunnerSub } from "../../shared/linked-sub.ts";
import type { LinkedPlace } from "../../shared/remote-agent.ts";
import type { ComputerLinks } from "../../shared/remote-links.ts";
import { LINK_WORDS_EN } from "../../shared/remote-link-words.ts";
import { assertModelSafe, FORGED, MODEL_UNSAFE_CHARS } from "../../shared/model-unsafe.test-util.ts";
import { createAutomationTools } from "../../agent/automation-tools.ts";
import { createChannelTools } from "../../agent/channel-tools.ts";
import { linkedPlaceBlock } from "../../agent/linked-place-prompt.ts";
import { createLinkedSubTools, helperSubStarter, type SubStarter, type SubTurnState } from "../../agent/linked-sub-tools.ts";
import { RequestBroker } from "../../agent/request-broker.ts";
import { describeSubAgentIdentity } from "../../agent/sub-agent-tools.ts";
import { pickHandoffRunner } from "../handoff/runner-pick.ts";
import { HelperTransportError } from "./helper-client.ts";
import { failureText } from "./linked-computers.ts";
import { referenceText } from "./linked-refs.ts";
import { listText, pickComputer, type LinkedComputerFacts } from "./linked-rules.ts";
import { quoted } from "./model-quote.ts";

const code = (char: string): string => `U+${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
const payload = (char: string): string => `x${char}${FORGED}`;
const CHILD = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

const claude = (model: string): LinkedSubAgent => ({ id: "claude-code", state: "usable", path: "/opt/bin/claude", models: [{ id: model, levels: [], isDefault: true }] });

function starterEnding(turn: SubTurnState): SubStarter {
  return {
    start: async () => ({ ok: true, sessionId: CHILD, turnId: "0123456789ab" }),
    state: async () => turn,
    stop: async () => undefined,
  };
}

async function subResult(sub: RunnerSub, turn: SubTurnState, model?: string): Promise<{ text: string; description: string }> {
  const [tool] = createLinkedSubTools({ sub, starter: starterEnding(turn), pollMs: 1 });
  assert.ok(tool !== undefined);
  const result = await tool.execute("call_1", { task: "t", ...(model === undefined ? {} : { model }) } as never, undefined, undefined, undefined as never);
  return { text: result.content.map((part) => ("text" in part ? part.text : "")).join(""), description: tool.description };
}

describe("表里的每个字过每个拼给模型的地方", () => {
  test("quoted：JSON 字符串里表里的字都写成 \\u 转义", () => {
    for (const char of MODEL_UNSAFE_CHARS) assertModelSafe(quoted(payload(char)), `quoted ${code(char)}`);
    assert.equal(quoted("a\u200eb\u061cc\u0085"), '"a\\u200eb\\u061cc\\u0085"');
  });

  test("linkedPlaceBlock：电脑、账号、家目录、工作文件夹、附加文件夹、程序位置、之前子会话的标题 / 型号 / 最后的回答", () => {
    for (const char of MODEL_UNSAFE_CHARS) {
      const bad = payload(char);
      const place: LinkedPlace = { computer: bad, os: "linux", account: bad, home: bad, agents: [{ id: "claude-code", present: true, path: bad, loggedIn: true }] };
      const sub: RunnerSub = {
        python: "/usr/bin/python3",
        helper: "/h/helper.py",
        agents: [claude("opus")],
        earlier: [
          { sessionId: "s1", agent: "claude-code", model: bad, title: bad, state: "done", text: bad },
          { sessionId: "s2", agent: "claude-code", title: "t", state: "failed", text: bad },
        ],
      };
      const block = linkedPlaceBlock({ place, cwd: bad, attached: [bad], sub });
      assertModelSafe(block, `linkedPlaceBlock ${code(char)}`);
      const rows = block.split("\n").filter((line) => line.startsWith("- s"));
      assert.equal(rows.length, 2, `linkedPlaceBlock ${code(char)}: ${JSON.stringify(rows)}`);
    }
  });

  test("linked_subsession：失败与被停时那边的原话、型号名、工具说明里的型号", async () => {
    for (const char of MODEL_UNSAFE_CHARS) {
      const bad = payload(char);
      const sub: RunnerSub = { python: "/usr/bin/python3", helper: "/h/helper.py", agents: [claude(bad)], earlier: [] };
      for (const state of ["failed", "stopped"] as const) {
        const { text, description } = await subResult(sub, { done: true, state, text: bad }, bad);
        assertModelSafe(text, `linked_subsession ${state} ${code(char)}`);
        assertModelSafe(description, `linked_subsession description ${code(char)}`);
      }
    }
  });

  test("助手拒了（HelperReply 的 message）：工具交回的原因只占一行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-model-chars-"));
    try {
      const message = MODEL_UNSAFE_CHARS.map((char) => `x${char}`).join("") + `\n${FORGED}`;
      const path = join(dir, "helper.mjs");
      const reply = JSON.stringify({ ok: false, error: { code: "busy", message } });
      await writeFile(path, `process.stdin.resume();\nprocess.stdin.on("end", () => process.stdout.write(${JSON.stringify(reply)} + "\\n"));\n`, "utf8");
      const sub: RunnerSub = { python: process.execPath, helper: path, agents: [claude("opus")], earlier: [] };
      const started = await helperSubStarter(sub, CHILD).start({ agent: sub.agents[0] as LinkedSubAgent, task: "t" });
      assert.equal(started.ok, false);
      if (!started.ok) assertModelSafe(started.reason, "helper refusal");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("互联电脑的目录、挑电脑的报错、ssh 的原话、引用的抬头", () => {
    const links = { links: [], okCount: 0 } as unknown as ComputerLinks;
    for (const char of MODEL_UNSAFE_CHARS) {
      const bad = payload(char);
      const computer: LinkedComputerFacts = {
        id: "c1",
        name: "gpubox",
        ssh: "dev@gpubox",
        team: null,
        account: "dev",
        os: "linux",
        line: { kind: null, address: bad },
        links,
        workspaces: [{ name: "proj", dir: bad, attached: [bad] }],
        agents: [{ id: "codex", present: true, path: bad }],
      };
      assertModelSafe(listText([computer], LINK_WORDS_EN), `listText ${code(char)}`);
      for (const [name, team] of [[bad, undefined], ["gpubox", bad]] as const) {
        const pick = pickComputer([computer], name, team);
        assert.equal(pick.ok, false);
        if (!pick.ok) assertModelSafe(pick.error, `pickComputer ${code(char)}`);
      }
      for (const reason of ["refused", "unknown"] as const) assertModelSafe(failureText("gpubox", new HelperTransportError(reason, bad)), `failureText ${reason} ${code(char)}`);
      assertModelSafe(failureText("gpubox", new Error(bad)), `failureText error ${code(char)}`);
      assertModelSafe(referenceText({ title: bad, whose: bad, from: bad, at: 0 }, []), `referenceText ${code(char)}`);
    }
  });

  test("交接选执行器：电脑名、别的电脑、型号", () => {
    for (const char of MODEL_UNSAFE_CHARS) {
      const bad = payload(char);
      const base = { host: bad, providers: [], parent: { providerId: "p", modelId: "m", thinkingLevel: "medium" }, remembered: null, elsewhere: [bad] } as const;
      for (const pick of [pickHandoffRunner({ ...base, claudeCode: "no-python3" }), pickHandoffRunner({ ...base, claudeCode: "missing", runner: "own", model: bad })]) {
        assert.equal(pick.ok, false, code(char));
        if (!pick.ok) assertModelSafe(pick.error, `pickHandoffRunner ${code(char)}`);
      }
    }
  });

  test("子智能体的名字、自动化卡的标题与插件、子会话通道交回的标题与工作台", async () => {
    for (const char of MODEL_UNSAFE_CHARS) {
      const bad = payload(char);
      const identity = describeSubAgentIdentity({ id: "p1", name: bad, role: "role" });
      assertModelSafe(identity, `describeSubAgentIdentity ${code(char)}`);

      const card: AutomationCardView = { id: "au1", title: bad, plugin: bad, schedule: { kind: "interval", unit: "minute", every: 15 }, target: "this_session", status: "active", nextRunAt: null, runCount: 0, maxRuns: 12 };
      const outcome: AutomationToolOutcome = { ok: true, text: "Automations:", automations: [card] };
      const automation: RequestBroker = new RequestBroker((event) => {
        setImmediate(() => automation.resolve((event as { requestId: string }).requestId, outcome));
      });
      const list = createAutomationTools(automation, "S").find((tool) => tool.name === "automation_list");
      assert.ok(list !== undefined);
      const listed = await list.execute("c", {} as never, undefined, undefined, undefined as never);
      assertModelSafe(listed.content.map((part) => ("text" in part ? part.text : "")).join(""), `automation_list ${code(char)}`);

      const delegated: DelegateOutcome = { ok: true, childId: "child-1", title: bad, card: { childId: "child-1", title: bad, modelId: "glm-5.3", thinkingLevel: "medium", workbench: bad } };
      const channel: RequestBroker = new RequestBroker((event) => {
        setImmediate(() => channel.resolve((event as { requestId: string }).requestId, delegated));
      });
      const delegate = createChannelTools(channel, "session-1", "root").find((tool) => tool.name === "delegate");
      assert.ok(delegate !== undefined);
      const result = await delegate.execute("c", { title: "t", task: "task" } as never, undefined, undefined, undefined as never);
      assertModelSafe(result.content.map((part) => ("text" in part ? part.text : "")).join(""), `delegate ${code(char)}`);
    }
  });
});
