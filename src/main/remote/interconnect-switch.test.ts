/**
 * 互联的总开关（设置 › 功能 的互联卡；能力页上「互联」那一行是同一个键）：关了，或一台互联电脑都没配，这一组工具一件都不注册。
 * 开轮的每一处（智能体会话的 submit / interrupt / compact，聊天的开轮）都经同一个判断；主进程里跟着它的接线也在这里核对。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { interconnectActive } from "./interconnect-switch.ts";
import { chatSystemPrompt } from "../../agent/chat-prompt.ts";
import { chatSessionTools } from "../../agent/chat-tools.ts";
import { RequestBroker } from "../../agent/request-broker.ts";
import { LINKED_TOOL_NAMES } from "../../shared/linked-computer.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const source = (path: string): Promise<string> => readFile(join(REPO, path), "utf8");

describe("开关与配置：缺一不可", () => {
  test("关着 ⇒ 不注册；没配互联电脑 ⇒ 不注册；开着且配了 ⇒ 注册", () => {
    assert.equal(interconnectActive(false, true), false);
    assert.equal(interconnectActive(true, false), false);
    assert.equal(interconnectActive(false, false), false);
    assert.equal(interconnectActive(true, true), true);
  });
});

describe("智能体会话：三处开轮都经它，结果决定 read_others、交接与 linked_*", () => {
  test("ipc.ts 的 submit / interrupt / compact 都用 interconnectActive(能力开关, 配了互联电脑)，没有绕过它的", async () => {
    const ipc = await source("src/main/agent/ipc.ts");
    assert.equal((ipc.match(/cloudSessions: interconnectActive\(capabilities\.interconnect, await readCloudSessions\(\)\)/g) ?? []).length, 3);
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
    assert.match(ipc, /if \(!isAskOrbitaChat\(meta, input\)\) return false;\s*return interconnectActive\(\(await readCapabilities\(null\)\)\.interconnect, await readCloudSessions\(\)\);/);
    assert.match(ipc, /cloudSessions: await readAskOrbitaLinked\(input\),/);
  });

  test("判出来是 false：不注册 linked_*，系统提示里没有那一段", () => {
    for (const [switchedOn, computers] of [[false, true], [true, false]] as const) {
      const linked = interconnectActive(switchedOn, computers);
      const built = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "c1", folders: { own: "/w", readable: [] }, attachedImages: () => [], featuresOff: [], linked });
      for (const name of LINKED_TOOL_NAMES) {
        assert.ok(!built.tools.includes(name), name);
        assert.ok(!built.customTools.some((tool) => tool.name === name), name);
      }
      assert.doesNotMatch(chatSystemPrompt("/w", [], linked), /linked_(computers|run|read_file|write_file)/);
    }
  });
});

describe("主进程接线：一个开关，设置一改就跟着走", () => {
  test("开关从设置建、设置写入时更新；连互联电脑的 ssh 都过它；侧栏、看会话、上传、团队、交接看守、read_task 都看它", async () => {
    const index = await source("src/main/index.ts");
    assert.match(index, /const interconnect = createInterconnectSwitch\(featureOn\(await settings\.read\(\), "interconnect"\)\);/);
    assert.match(index, /interconnect\.set\(featureOn\(next, "interconnect"\)\);/);
    assert.match(index, /const routedExec = gateExecutor\(interconnect, createSystemSshExecutor\(\{ route: lineRoute \}\)\);/);
    assert.match(index, /const routedStreamer = gateStreamer\(interconnect, createSystemSshStreamer\(\{ route: lineRoute \}\)\);/);
    assert.match(index, /homeExec: gateExecutor\(interconnect, createSystemSshExecutor\(\)\),/);
    assert.equal((index.match(/createSystemSshExecutor\(/g) ?? []).length, 2, "没有不过开关的 ssh");
    assert.equal((index.match(/^\s+interconnect,$/gm) ?? []).length, 4, "RemoteService、RemoteChatService、MirrorService、TeamService 都拿到开关");
    assert.match(index, /requestSidebarSync: \(\) => void remoteService\.syncSoon\(\),\s*interconnect,/);
    assert.match(index, /new HandoffWatcher\(handoffs, undefined, interconnect\)/);
    assert.match(index, /applyReadTask\(sessions, event, workspaces, channels, externalSessions, interconnect\.on\(\) \? myCloudSessions : undefined\)/);
    assert.match(index, /featuresOff: async \(\) => featuresOff\(await settings\.read\(\)\),/);
  });
});

describe("默认开着", () => {
  test("老设置文件没有这个键 = 开；只有明写 false 才关；开关只在值变了时通知", async () => {
    const { featureOn } = await import("../../shared/settings.ts");
    const { createInterconnectSwitch } = await import("./interconnect-switch.ts");
    assert.equal(featureOn({}, "interconnect"), true);
    assert.equal(featureOn({ features: {} }, "interconnect"), true);
    assert.equal(featureOn({ features: { terminal: false } }, "interconnect"), true);
    assert.equal(featureOn({ features: { interconnect: false } }, "interconnect"), false);
    const control = createInterconnectSwitch(true);
    const seen: boolean[] = [];
    control.onChange((on) => seen.push(on));
    control.set(true);
    control.set(false);
    control.set(false);
    control.set(true);
    assert.deepEqual(seen, [false, true]);
  });
});
