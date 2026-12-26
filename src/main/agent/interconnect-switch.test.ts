/**
 * 能力页上「互联」的开关是人的关机键：关了，或一台互联电脑都没配，这一组工具一件都不注册。
 * 开轮的每一处（智能体会话的 submit / interrupt / compact，聊天的开轮）都经同一个判断。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { interconnectToolsOn } from "./interconnect-switch.ts";
import { chatSystemPrompt } from "../../agent/chat-prompt.ts";
import { chatSessionTools } from "../../agent/chat-tools.ts";
import { RequestBroker } from "../../agent/request-broker.ts";
import { LINKED_TOOL_NAMES } from "../../shared/linked-computer.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const source = (path: string): Promise<string> => readFile(join(REPO, path), "utf8");

describe("开关与配置：缺一不可", () => {
  test("关着 ⇒ 不注册；没配互联电脑 ⇒ 不注册；开着且配了 ⇒ 注册", () => {
    assert.equal(interconnectToolsOn(false, true), false);
    assert.equal(interconnectToolsOn(true, false), false);
    assert.equal(interconnectToolsOn(false, false), false);
    assert.equal(interconnectToolsOn(true, true), true);
  });
});

describe("智能体会话：三处开轮都经它，结果决定 read_others、交接与 linked_*", () => {
  test("ipc.ts 的 submit / interrupt / compact 都用 interconnectToolsOn(能力开关, 配了互联电脑)，没有绕过它的", async () => {
    const ipc = await source("src/main/agent/ipc.ts");
    assert.equal((ipc.match(/cloudSessions: interconnectToolsOn\(capabilities\.interconnect, await readCloudSessions\(\)\)/g) ?? []).length, 3);
    assert.equal((ipc.match(/cloudSessions: await readCloudSessions\(\)/g) ?? []).length, 0);
    assert.match(ipc, /interconnect: assembly\.plugins\.includes\(INTERCONNECT_PLUGIN\)/);
  });

  test("runtime：read_others、linked_* 与交接（根会话）只在 cloudSessions 时进名单、注册", async () => {
    const runtime = await source("src/agent/runtime.ts");
    assert.match(runtime, /\.\.\.\(cloudSessions \? \["read_others", \.\.\.LINKED_TOOL_NAMES\] : \[\]\)/);
    assert.match(runtime, /\.\.\.\(cloudSessions && role === "root" \? HANDOFF_TOOL_NAMES : \[\]\)/);
    assert.match(runtime, /\.\.\.\(cloudSessions \? \[createReadOthersTool\(requestBroker, command\.sessionId\), \.\.\.createLinkedTools\(requestBroker, command\.sessionId\)\] : \[\]\)/);
    assert.match(runtime, /\.\.\.\(cloudSessions && role === "root" \? createHandoffTools\(requestBroker, command\.sessionId\) : \[\]\)/);
    assert.match(runtime, /const cloudSessions = command\.cloudSessions === true;/);
  });
});

describe("「问璇玑」的聊天：互联关了或没配电脑，同样一件都没有、提示里也没有那一段", () => {
  test("聊天开轮按 Home 的能力开关与配了互联电脑判，经同一个函数", async () => {
    const ipc = await source("src/main/agent/ipc.ts");
    assert.match(ipc, /if \(!isAskOrbitaChat\(meta, input\)\) return false;\s*return interconnectToolsOn\(\(await readCapabilities\(null\)\)\.interconnect, await readCloudSessions\(\)\);/);
    assert.match(ipc, /cloudSessions: await readAskOrbitaLinked\(input\),/);
  });

  test("判出来是 false：不注册 linked_*，系统提示里没有那一段", () => {
    for (const [switchedOn, computers] of [[false, true], [true, false]] as const) {
      const linked = interconnectToolsOn(switchedOn, computers);
      const built = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "c1", folders: { own: "/w", readable: [] }, attachedImages: () => [], featuresOff: [], linked });
      for (const name of LINKED_TOOL_NAMES) {
        assert.ok(!built.tools.includes(name), name);
        assert.ok(!built.customTools.some((tool) => tool.name === name), name);
      }
      assert.doesNotMatch(chatSystemPrompt("/w", [], linked), /linked_(computers|run|read_file|write_file)/);
    }
  });
});
