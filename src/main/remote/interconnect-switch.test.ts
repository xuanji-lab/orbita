/**
 * 互联的总开关（设置 › 功能 的互联卡；能力页上「互联」那一行是同一个键）：关了，或一台互联电脑都没配，这一组工具一件都不注册。
 * 开轮的每一处（智能体会话的 submit / interrupt / compact，聊天的开轮）都经同一个判断；主进程里跟着它的接线也在这里核对。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { interconnectActive } from "./interconnect-switch.ts";
import { chatSystemPrompt } from "../../agent/chat-prompt.ts";
import { chatSessionTools } from "../../agent/chat-tools.ts";
import { RequestBroker } from "../../agent/request-broker.ts";
import { LINKED_TOOL_NAMES } from "../../shared/linked-computer.ts";
import { readSourceAsync } from "../../shared/source-text.test-util.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const source = (path: string): Promise<string> => readSourceAsync(join(REPO, path));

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
    assert.equal(
      (index.match(/^\s+interconnect,$/gm) ?? []).length,
      6,
      "RemoteService、RemoteChatService、MirrorService、TeamService、HandoffService、registerRemoteIpc 都拿到开关",
    );
    assert.match(index, /const interconnect = createInterconnectSwitch\([^\n]*\);\s*gateAllSsh\(interconnect\);/, "开关一建好就接到本进程每一个起 ssh 的地方");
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

/**
 * 主进程里能起子进程的每一个文件都列在这里，各自说清起的是什么。新加一处 child_process（不管起的是什么）这条就失败：
 * 要么它起的不是 ssh，写进 NEVER_SSH；要么它起 ssh，那就该经 local-run.ts / ssh-exec.ts（它们起进程前问 sshAllowed）。
 */
const GATED: Readonly<Record<string, string>> = {
  "src/main/remote/local-run.ts": "runLocal / runLocalWithInput：程序是 ssh 时先问 sshAllowed",
  "src/main/remote/ssh-exec.ts": "ssh 执行器与 spawnLineStream（长连接、线路体检）：起 ssh 之前先问 sshAllowed",
};

const NEVER_SSH: Readonly<Record<string, string>> = {
  "src/main/index.ts": "taskkill、tasklist、Windows Sandbox",
  "src/main/plugin/install.ts": "git clone 插件（git 自己的 ssh 地址，不是互联电脑）",
  "src/main/docx-export/probe.ts": "pandoc --version",
  "src/main/docx-export/export.ts": "pandoc、taskkill",
  "src/main/office/cli.ts": "officecli、taskkill",
  "src/main/review/git-source.ts": "本机 git",
  "src/main/browser/chrome-import.ts": "读本机浏览器的钥匙串命令",
  "src/main/latex/synctex.ts": "synctex",
  "src/main/latex/package-names.ts": "kpsewhich / tlmgr",
  "src/main/latex/chktex.ts": "chktex",
  "src/main/latex/run.ts": "latexmk 一族、taskkill",
  "src/main/latex/probe.ts": "TeX 发行版探测",
  "src/main/latex/packages.ts": "tlmgr",
  "src/main/planet/avatar.ts": "python3 头像脚本",
  "src/main/computer-use/qemu-vm.ts": "qemu",
  "src/main/computer-use/capability.ts": "本机虚拟化能力探测",
  "src/main/remote/runner-source.ts": "bun 构建 runner",
  "src/main/remote/test-rig.ts": "只给测试：sh 在本机扮演互联电脑",
  "src/main/fifo.test-util.ts": "只给测试：mkfifo 建 FIFO",
};

async function mainSources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await mainSources(path)));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

const repoPath = (path: string): string => relative(REPO, path).split(sep).join("/");

describe("主进程里每一个能起 ssh 的地方都过开关", () => {
  test("能起子进程的文件一个不漏都在清单里；起 ssh 的只有经开关的那两个", async () => {
    const spawning: string[] = [];
    for (const path of await mainSources(join(REPO, "src", "main"))) {
      const text = await readSourceAsync(path);
      if (/(from\s+|require\(\s*|import\(\s*)["']((node:)?child_process|execa|cross-spawn|node-pty)["']/.test(text)) spawning.push(repoPath(path));
    }
    assert.deepEqual(spawning.sort(), [...Object.keys(GATED), ...Object.keys(NEVER_SSH)].sort(), "清单与代码对不上：新的起进程的地方要写进来并说清起的是什么");
    for (const path of Object.keys(NEVER_SSH)) {
      const text = await source(path);
      assert.doesNotMatch(text, /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\(\s*["'`][^"'`]*\bssh(\.exe)?["'`]/, `${path} 起了 ssh，却不经开关`);
    }
  });

  test("经开关的那两个：每一处 spawn 前面都问了 sshAllowed", async () => {
    const run = await source("src/main/remote/local-run.ts");
    assert.equal((run.match(/\bspawn\(/g) ?? []).length, 2);
    assert.equal((run.match(/if \(isSshProgram\(file\) && !sshAllowed\(\)\) return Promise\.resolve\(\{ \.\.\.SWITCHED_OFF \}\);\n\s+return new Promise/g) ?? []).length, 2);
    const ssh = await source("src/main/remote/ssh-exec.ts");
    assert.equal((ssh.match(/\bspawn\(/g) ?? []).length, 2);
    assert.match(ssh, /if \(!sshAllowed\(\)\) \{\n\s+resolve\(\{[^}]*spawnError: INTERCONNECT_OFF_DETAIL \}\);\n\s+return;\n\s+\}\n\s+const routed = route\(request\.target\);[\s\S]{0,400}const child = spawn\("ssh"/);
    assert.match(ssh, /export function spawnLineStream\([\s\S]{0,300}\{\n\s+if \(isSshProgram\(file\) && !sshAllowed\(\)\) \{/);
  });
});
