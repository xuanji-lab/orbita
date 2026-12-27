import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderDto } from "@shared/provider";
import type { CloudOs, CloudProbe } from "../../../../shared/remote-setup.ts";
import { effectiveEnginePick, pickerProvidersOf } from "./remote-engine-pick.ts";
import { accountOfSsh, AGENT_INSTALL_DONE, agentInstallEnded, agentInstallRemote, CLAUDE_INSTALL_ONLY, claudeCodeKnownOf, engineIsMenu, linkedEngineMenu, linkedPickerPlan, noteClaudeCode, runnerKnownOf } from "./linked-agent.ts";
import type { MenuItem } from "../../shell/Menu";
import { filterMenuItems } from "../../shell/menu-items.ts";
import { devBuildFailure, RUNNER_BUILD_COMMAND, showsInstallLine } from "./runner-install-store.ts";
import { sshSessionCommand } from "./terminal-command.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";

const keyed = {
  id: "north",
  displayName: "north",
  endpoint: { api: "openai-completions", baseUrl: "https://north.example.invalid/v1" },
  auth: { scheme: "api_key", hasSecret: true, masked: "sk-…" },
  models: { declared: [{ id: "north-a" }] },
} as ProviderDto;

const reachable = (claudePath: string | null, os: CloudOs = "linux"): CloudProbe => ({
  reachable: true,
  me: null,
  people: [],
  home: "/home/orbita-1a2b3c4d",
  claudePath,
  python3: true,
  os,
  loginDirs: [],
  loginDir: null,
});

describe("选模型菜单：Claude Code 只在那个账号用得了时列出", () => {
  test("确知没有：不列 Claude Code，新开的会话直接落在我的模型上", () => {
    const plan = linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode: false, engine: null });
    assert.equal(plan.claudeCode, false);
    assert.deepEqual(effectiveEnginePick({ stored: null, plan, providers: [keyed], session: null }), {
      kind: "orbita",
      choice: { providerId: "north", modelId: "north-a", thinkingLevel: "medium" },
    });
  });

  test("确知能用、还不知道：照旧列着，没选过的新会话是 Claude Code", () => {
    for (const claudeCode of [true, null]) {
      const plan = linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode, engine: null });
      assert.equal(plan.claudeCode, true);
      assert.deepEqual(effectiveEnginePick({ stored: null, plan, providers: [keyed], session: null }), { kind: "claude-code" });
    }
  });

  test("连不上的那次不改记着的：记着能用的仍是能用，从没连上过的仍是不知道", () => {
    const offline: CloudProbe = { reachable: false, reason: "timeout", detail: "" };
    noteClaudeCode("cedarbox", reachable("/home/orbita-1a2b3c4d/.local/bin/claude"));
    noteClaudeCode("cedarbox", offline);
    assert.equal(claudeCodeKnownOf("cedarbox"), true);
    assert.equal(linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode: claudeCodeKnownOf("cedarbox"), engine: null }).claudeCode, true);
    noteClaudeCode("elmbox", offline);
    assert.equal(claudeCodeKnownOf("elmbox"), null);
  });

  test("按电脑的名字记最近一次连上的结果；连不上不改记着的", () => {
    assert.equal(claudeCodeKnownOf("pinebox"), null);
    noteClaudeCode("pinebox", reachable(null));
    assert.equal(claudeCodeKnownOf("pinebox"), false);
    noteClaudeCode("pinebox", { reachable: false, reason: "timeout", detail: "" });
    assert.equal(claudeCodeKnownOf("pinebox"), false);
    noteClaudeCode("pinebox", reachable("/home/orbita-1a2b3c4d/.local/bin/claude"));
    assert.equal(claudeCodeKnownOf("pinebox"), true);
  });

  test("RemoteChat 用这个口径，不再写死 claudeCodeUsable: true", () => {
    const chat = readFileSync(new URL("./RemoteChat.tsx", import.meta.url), "utf8");
    assert.match(chat, /const claudeCodeThere = useClaudeCodeThere\(target\.host, target\.isNew\);/);
    assert.match(chat, /linkedPickerPlan\(\{ providers: pickerProvidersOf\(usable\), claudeCode: claudeCodeThere, engine: engineNow, runner: runnerThere \}\)/);
    assert.match(chat, /const runnerThere = runnerKnownOf\(target\.host, supply\);/);
    assert.doesNotMatch(chat, /claudeCodeUsable: true/);
  });
});

describe("选模型菜单：这个应用放不了执行器的电脑，我的服务不列", () => {
  const bundled = { kind: "bundled" as const, targets: ["linux-arm64", "linux-x64"] };
  test("打包的应用、连上看到是 macOS：我的服务不列，说一句为什么；Claude Code 照旧", () => {
    noteClaudeCode("mac-box", reachable("/Users/team/.local/bin/claude", "macos"));
    const runner = runnerKnownOf("mac-box", bundled);
    assert.equal(runner, false);
    const plan = linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode: true, engine: null, runner });
    assert.deepEqual(plan.providerIds, []);
    assert.equal(plan.withheld, "no-runner");
    assert.equal(plan.claudeCode, true);
    assert.equal(zh.remoteAgent.withheld["no-runner"]("mac-box").includes("mac-box"), true);
    assert.equal(en.remoteAgent.withheld["no-runner"]("mac-box").includes("mac-box"), true);
  });
  test("Linux 的、从源码跑的、还没连上过的、应用还没回话的：照旧列着", () => {
    noteClaudeCode("linux-box", reachable(null));
    assert.equal(runnerKnownOf("linux-box", bundled), true);
    noteClaudeCode("dev-mac", reachable(null, "macos"));
    assert.equal(runnerKnownOf("dev-mac", { kind: "builds" }), true);
    assert.equal(runnerKnownOf("never-seen", bundled), null);
    assert.equal(runnerKnownOf("linux-box", null), null);
    for (const runner of [true, null]) {
      assert.deepEqual(linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode: true, engine: null, runner }).providerIds, ["north"]);
    }
  });
  test("坏了的安装（一份都没带）：连上的哪台都不列", () => {
    assert.equal(runnerKnownOf("linux-box", { kind: "bundled", targets: [] }), false);
  });
});

describe("选模型菜单分两节：那台电脑上的、我的服务", () => {
  const second = { ...keyed, id: "south", displayName: "south", models: { declared: [{ id: "south-b" }] } } as ProviderDto;
  const mine: MenuItem[] = [
    { id: "north:north-a", label: "North A", searchText: "north-a north" },
    { id: "south:south-b", label: "South B", searchText: "south-b south" },
  ];
  const avatar = "avatar";
  const menu = (engine: "claude-code" | "orbita" | null, words = zh.remoteAgent, claudeCode: boolean | null = true) => {
    const picked: string[] = [];
    const plan = linkedPickerPlan({ providers: pickerProvidersOf([keyed, second]), claudeCode, engine });
    const sections = linkedEngineMenu({
      plan,
      host: "gpubox",
      words,
      claudeCodeChecked: engine === "claude-code",
      onClaudeCode: () => picked.push("claude-code"),
      claudeCodeAvatar: avatar,
      mine,
    });
    return { ...sections, picked, plan };
  };
  const outline = (items: readonly MenuItem[]) => items.map((item) => (item.header === true ? `# ${item.label}` : item.label));

  test("新会话：「gpubox 上的」Claude Code（行里不写电脑名）与「我的服务」各一节、各带组头", () => {
    const { there, mine: own, picked } = menu(null);
    assert.deepEqual(outline(there), ["# gpubox 上的", "Claude Code"]);
    assert.deepEqual(outline(own), ["# 我的服务", "North A", "South B"]);
    there.find((item) => item.id === "claude-code")?.onSelect?.();
    assert.deepEqual(picked, ["claude-code"]);
    const english = menu(null, en.remoteAgent);
    assert.deepEqual([...outline(english.there), ...outline(english.mine)], ["# On gpubox", "Claude Code", "# Your own services", "North A", "South B"]);
  });

  test("组头用说明那一档字（headerNote），不可点；Claude Code 一行和模型行一样带头像格，选中只靠 checked（没有另画的勾）", () => {
    const { there, mine: own } = menu(null);
    for (const head of [there[0], own[0]]) {
      assert.equal(head?.header, true);
      assert.equal(head?.headerNote, true);
      assert.equal(head?.onSelect, undefined);
    }
    const row = there[1];
    assert.equal(row?.avatar, avatar);
    assert.equal(row?.icon, undefined);
    assert.equal(row?.checked, false);
    assert.equal(menu("claude-code").there[1]?.checked, true);
  });

  test("空的那一节连组头都不出：确知没有 Claude Code 只剩我的服务；一家都用不了只剩 Claude Code", () => {
    const noCc = menu(null, zh.remoteAgent, false);
    assert.deepEqual(noCc.there, []);
    assert.deepEqual(outline(noCc.mine), ["# 我的服务", "North A", "South B"]);
    const none = linkedEngineMenu({
      plan: linkedPickerPlan({ providers: [], claudeCode: true, engine: null }),
      host: "gpubox",
      words: zh.remoteAgent,
      claudeCodeChecked: true,
      onClaudeCode: () => undefined,
      claudeCodeAvatar: avatar,
      mine: [],
    });
    assert.deepEqual(outline(none.there), ["# gpubox 上的", "Claude Code"]);
    assert.deepEqual(none.mine, []);
  });

  test("发过第一句之后只列那一边：Claude Code 跑的只有它那一行，我的服务跑的只有我的模型", () => {
    const cc = menu("claude-code");
    assert.deepEqual(outline(cc.there), ["# gpubox 上的", "Claude Code"]);
    assert.deepEqual(cc.mine, []);
    const own = menu("orbita");
    assert.deepEqual(own.there, []);
    assert.deepEqual(outline(own.mine), ["# 我的服务", "North A", "South B"]);
  });

  test("搜索两节一起筛；一节筛空了，它的组头跟着没", () => {
    const { there, mine: own } = menu(null);
    const search = (q: string) => [...outline(filterMenuItems(there, q)), ...outline(filterMenuItems(own, q))];
    assert.deepEqual(search("south"), ["# 我的服务", "South B"]);
    assert.deepEqual(search("claude"), ["# gpubox 上的", "Claude Code"]);
    assert.deepEqual(search("a"), ["# gpubox 上的", "Claude Code", "# 我的服务", "North A"]);
    assert.deepEqual(search("nothing-here"), []);
    assert.deepEqual(filterMenuItems(own, ""), own);
  });

  test("filterMenuItems：搜组头自己的字留整组；按 searchText 也搜得到", () => {
    const { there, mine: own } = menu(null);
    assert.deepEqual(outline(filterMenuItems(own, "我的服务")), ["# 我的服务", "North A", "South B"]);
    assert.deepEqual(outline(filterMenuItems(there, "gpubox")), ["# gpubox 上的", "Claude Code"]);
    assert.deepEqual(outline(filterMenuItems(own, "north-a")), ["# 我的服务", "North A"]);
    const rows: MenuItem[] = [{ id: "x", label: "Display", searchText: "hidden-id" }, { id: "r", label: "", rule: true }, { id: "y", label: "Other" }];
    assert.deepEqual(outline(filterMenuItems(rows, "hidden")), ["Display"]);
  });

  test("引擎那一格是菜单还是标记：多于一项可选、或有一句说明少了什么，才是菜单", () => {
    assert.equal(engineIsMenu(menu("claude-code").plan, 2), false);
    assert.equal(engineIsMenu(menu(null).plan, 2), true);
    assert.equal(engineIsMenu(menu("orbita").plan, 2), true);
    assert.equal(engineIsMenu(menu("orbita").plan, 1), false);
    assert.equal(engineIsMenu(linkedPickerPlan({ providers: [], claudeCode: true, engine: null }), 0), false);
    const withheld = linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode: true, engine: null, runner: false });
    assert.equal(withheld.withheld, "no-runner");
    assert.equal(engineIsMenu(withheld, 1), true);
    const ccAndOne = linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode: true, engine: null });
    assert.equal(ccAndOne.withheld, null);
    assert.equal(engineIsMenu(ccAndOne, 1), true, "Claude Code 加我的一个模型：两项可选，是菜单");
    const ownOnly = linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode: false, engine: null });
    assert.equal(ownOnly.withheld, null);
    assert.equal(engineIsMenu(ownOnly, 1), false);
    assert.equal(engineIsMenu(ownOnly, 2), true);
  });

  test("Claude Code 定死的会话不再说「换不成我的服务」，字表里也删了；我的服务定死的那句照旧", () => {
    for (const words of [zh, en]) assert.equal(typeof words.remoteAgent.locked, "string");
    assert.equal(zh.remoteAgent.locked, "这条会话用我的服务跑，换不成 Claude Code。新开一条就能选。");
    const chat = readFileSync(new URL("./RemoteChat.tsx", import.meta.url), "utf8");
    assert.match(chat, /plan\.lockedTo === "orbita" \? t\.remoteAgent\.locked : null/);
    assert.match(chat, /\{!engineIsMenu\(plan, models\) \? \(\s*<span className="remote-marker remote-engine-marker">/);
  });

  test("组头的字：zh 是纯中文、贴着拉丁字母的一侧空一格；RemoteChat 经这里排菜单", () => {
    assert.equal(zh.remoteAgent.sectionThere("gpubox"), "gpubox 上的");
    assert.equal(zh.remoteAgent.sectionThere("实验室"), "实验室上的");
    assert.equal(zh.remoteAgent.sectionMine, "我的服务");
    const chat = readFileSync(new URL("./RemoteChat.tsx", import.meta.url), "utf8");
    assert.match(chat, /head=\{menu\(\[\]\)\.there\}\s*arrange=\{\(rows\) => menu\(rows\)\.mine\}/);
    assert.doesNotMatch(chat, /claudeCodeItem|leading=\{leading\}/);
    const picker = readFileSync(new URL("../settings/model-menu.tsx", import.meta.url), "utf8");
    assert.match(picker, /props\.arrange !== undefined \? props\.arrange\(rows\)/);
    assert.match(picker, /items=\{isCard \|\| props\.head === undefined \? withLeading\(visible\) : \[\.\.\.props\.head, \.\.\.withLeading\(visible\)\]\}/);
    assert.match(picker, /headItems=\{isCard \? props\.head : undefined\}/);
    assert.match(picker, /widthItems=\{isCard \? withLeading\(all\) : undefined\}/);
  });

  test("Menu：headItems 在左栏之上占满宽、同样被搜索筛、键盘先走它；headerNote 的组头不留图标槽、用 xs 三级墨", () => {
    const shell = readFileSync(new URL("../../shell/Menu.tsx", import.meta.url), "utf8");
    assert.match(shell, /const visibleHead = filterMenuItems\(props\.headItems \?\? \[\], /);
    assert.match(shell, /const enabled = \[\.\.\.visibleHead, \.\.\.visible\]\.filter\(/);
    assert.ok(shell.indexOf("visibleHead.map(") < shell.indexOf("ref={bodyRef}"), "那一节画在左栏与清单之前");
    assert.match(shell, /gridTemplateColumns: note \? "minmax\(0,1fr\) auto"/);
    assert.match(shell, /\.\.\.\(note\s*\? \{\s*fontSize: "var\(--font-size-xs\)",\s*fontWeight: "var\(--weight-regular\)",\s*color: "var\(--color-text-tertiary\)",/);
    assert.match(shell, /\{!note && \(/);
    assert.match(shell, /\{visible\.length === 0 && \(query\.trim\(\) === "" \|\| visibleHead\.length === 0\) && \(/, "搜到的只在上面那一节时，清单不说「没有匹配的模型」；没搜时（星标为空）照说");
  });

  test("定高卡片按最高的那一档行量：排在最前的组头、单行行不把六行的卡片压矮", () => {
    const shell = readFileSync(new URL("../../shell/Menu.tsx", import.meta.url), "utf8");
    assert.match(shell, /const rows = \[\.\.\.\(listRef\.current\?\.querySelectorAll<HTMLElement>\("button"\) \?\? \[\]\)\];/);
    assert.match(shell, /const rowHeight = Math\.max\(0, \.\.\.probes\.map\(/);
  });
});

describe("链接会话的输入栏：与本机输入栏同一个顺序，没有「发出去直接执行」", () => {
  const chat = readFileSync(new URL("./RemoteChat.tsx", import.meta.url), "utf8");
  const bar = chat.slice(chat.indexOf("function RemoteBar("), chat.indexOf("interface EngineChooser"));
  test("先是电脑那一格，再是模型、思考档", () => {
    const marker = bar.indexOf('className="remote-marker"');
    const engine = bar.indexOf("<EngineChoosers");
    const choosers = bar.indexOf("<RemoteChoosers");
    assert.ok(marker > 0 && engine > marker && choosers > engine, "顺序：电脑 → 模型 → 思考档");
  });
  test("那句话和它的两条悬停说明都没了，字表里也删了", () => {
    assert.doesNotMatch(chat, /autoExec|remote-autoexec/);
    const css = readFileSync(new URL("../../styles.css", import.meta.url), "utf8");
    assert.doesNotMatch(css, /remote-autoexec/);
    assert.match(css, /\.remote-bar \{\s*display: contents;\s*\}/);
    assert.match(css, /\.composer-bottom-bar > \.remote-bar > :has\(> \.chip-think\)/);
    for (const words of [zh, en]) {
      assert.equal("autoExec" in words.remoteChat, false);
      assert.equal("autoExecTip" in words.remoteChat, false);
      assert.equal("autoExecTip" in words.remoteAgent, false);
    }
  });
  test("在 X 上只能读写文件那一句照旧", () => {
    assert.match(chat, /choosable && pick\?\.kind === "orbita" && data\.records\.length === 0 && echo === null && outgoing === null && \(\s*<Notice icon="info">\{t\.remoteAgent\.toolsNote\(target\.host\)\}<\/Notice>/);
    assert.equal(zh.remoteAgent.toolsNote("gpubox"), "在 gpubox 上只能读写文件、用命令行和搜索。浏览器、插件这些本机的工具不带过去。");
  });
});

describe("本机备执行器那一行", () => {
  test("备的时候出那一行；放好了、失败了不出", () => {
    assert.equal(showsInstallLine({ phase: "local" }), true);
    assert.equal(showsInstallLine({ phase: "preparing" }), true);
    assert.equal(showsInstallLine({ phase: "ready" }), false);
    assert.equal(showsInstallLine({ phase: "failed", failure: "build", detail: "" }), false);
    assert.match(zh.remoteAgent.installing.local, /这台电脑上准备.*第一次可能要几分钟/);
    assert.match(en.remoteAgent.installing.local, /on this computer.*first time can take a few minutes/);
  });
  test("从源码跑的实例里备不好、超时：那句话点名 bun run build:runner；打包的、别的失败不点", () => {
    assert.equal(devBuildFailure("build", { kind: "builds" }), true);
    assert.equal(devBuildFailure("build-timeout", { kind: "builds" }), true);
    assert.equal(devBuildFailure("build", { kind: "bundled", targets: [] }), false);
    assert.equal(devBuildFailure("upload", { kind: "builds" }), false);
    assert.equal(devBuildFailure("build", null), false);
    for (const words of [zh, en]) {
      for (const sentence of Object.values(words.remoteAgent.installFailedDev)) assert.match(sentence(RUNNER_BUILD_COMMAND), /bun run build:runner/);
    }
  });
});

describe("团队账号", () => {
  test("地址里的账号；没写账号是 null", () => {
    assert.equal(accountOfSsh("orbita-1a2b3c4d@labbox:2201"), "orbita-1a2b3c4d");
    assert.equal(accountOfSsh("labbox"), null);
    assert.equal(accountOfSsh("not an address"), null);
  });
});

describe("经终端装的四家", () => {
  test("Claude Code：官方安装脚本、不用 sudo，装好后打开 ~/.local/bin/claude，最后打出标记", () => {
    const remote = agentInstallRemote("claude-code", null, "/home/orbita-1a2b3c4d");
    assert.equal(remote, "curl -fsSL https://claude.ai/install.sh | bash && $HOME/.local/bin/claude; echo orbita-agent-install-$(echo done)");
    assert.doesNotMatch(remote, /sudo/);
    assert.equal(agentInstallRemote("claude-code", "/home/orbita-1a2b3c4d/.claude", "/home/orbita-1a2b3c4d"), remote);
    assert.match(agentInstallRemote("claude-code", "/srv/team/.claude", "/home/orbita-1a2b3c4d"), /&& CLAUDE_CONFIG_DIR=\/srv\/team\/\.claude \$HOME\/\.local\/bin\/claude;/);
  });

  test("另外三家：各自官方的那一行；Kimi、Antigravity 装好后打开它装到的那个命令，Codex 的安装脚本自己问，不再打开第二次；登录目录与它们无关", () => {
    assert.equal(agentInstallRemote("codex", null, null), "curl -fsSL https://chatgpt.com/codex/install.sh | sh; echo orbita-agent-install-$(echo done)");
    assert.equal(agentInstallRemote("kimi", null, null), "curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash && $HOME/.kimi-code/bin/kimi; echo orbita-agent-install-$(echo done)");
    assert.equal(agentInstallRemote("antigravity", null, null), "curl -fsSL https://antigravity.google/cli/install.sh | bash && $HOME/.local/bin/agy; echo orbita-agent-install-$(echo done)");
    assert.equal(agentInstallRemote("codex", "/srv/team/.claude", "/home/x"), agentInstallRemote("codex", null, null));
    for (const agent of ["kimi", "antigravity"] as const) {
      assert.equal(agentInstallRemote(agent, "/srv/team/.claude", "/home/x"), agentInstallRemote(agent, null, null));
      assert.doesNotMatch(agentInstallRemote(agent, "/srv/team/.claude", "/home/x"), /CLAUDE_CONFIG_DIR/);
    }
    for (const agent of ["claude-code", "codex", "kimi", "antigravity"] as const) assert.doesNotMatch(agentInstallRemote(agent, null, null), /sudo/);
  });

  test("「问璇玑」经 linked_run 跑的只是 Claude Code 那一行安装", () => {
    assert.equal(CLAUDE_INSTALL_ONLY, "curl -fsSL https://claude.ai/install.sh | bash");
  });

  test("三种 shell 都拼得出 ssh -t 那一行，以团队账号登进去", () => {
    const remote = agentInstallRemote("kimi", null, null);
    assert.equal(sshSessionCommand("orbita-1a2b3c4d@labbox", "posix", remote), `ssh -t -- orbita-1a2b3c4d@labbox '${remote}'`);
    assert.equal(sshSessionCommand("orbita-1a2b3c4d@labbox", "powershell", remote), `ssh -t -- orbita-1a2b3c4d@labbox '${remote}'`);
    assert.equal(sshSessionCommand("orbita-1a2b3c4d@labbox", "cmd", remote), `ssh -t -- orbita-1a2b3c4d@labbox "${remote}"`);
  });

  test("标记只认跑出来的那一行：终端回显的命令行、半截都不算；带颜色码、\\r\\n 照认", () => {
    const remote = agentInstallRemote("claude-code", null, null);
    assert.equal(agentInstallEnded(`$ ssh -t -- orbita-1a2b3c4d@labbox '${remote}'\r\n`), false);
    assert.equal(agentInstallEnded("orbita-agent-install-do"), false);
    assert.equal(agentInstallEnded(`Login successful\r\n${AGENT_INSTALL_DONE}\r\n`), true);
    assert.equal(agentInstallEnded(`\x1b[0m${AGENT_INSTALL_DONE}\x1b[K\r\n`), true);
  });

  test("一行里只是夹着标记（提示符、折行的回显）不算结束；带颜色、整行就是标记的才算", () => {
    assert.equal(agentInstallEnded(`orbita-1a2b3c4d@labbox:~$ echo ${AGENT_INSTALL_DONE}\r\n`), false);
    assert.equal(agentInstallEnded(`> ${AGENT_INSTALL_DONE}\r\n`), false);
    assert.equal(agentInstallEnded(`${AGENT_INSTALL_DONE}'\r\n`), false);
    assert.equal(agentInstallEnded(`xx${AGENT_INSTALL_DONE}\n`), false);
    assert.equal(agentInstallEnded(`\x1b[1;32m${AGENT_INSTALL_DONE}\x1b[0m\r\n`), true);
    assert.equal(agentInstallEnded(`  ${AGENT_INSTALL_DONE}  \n`), true);
  });

  const runs: { agent: "claude-code" | "codex" | "kimi" | "antigravity"; url: string; pipe: string; rel: string; opens: boolean }[] = [
    { agent: "claude-code", url: "https://claude.ai/install.sh", pipe: "bash", rel: ".local/bin/claude", opens: true },
    { agent: "codex", url: "https://chatgpt.com/codex/install.sh", pipe: "sh", rel: ".local/bin/codex", opens: false },
    { agent: "kimi", url: "https://code.kimi.ai/kimi-code/install.sh", pipe: "bash", rel: ".kimi-code/bin/kimi", opens: true },
    { agent: "antigravity", url: "https://antigravity.google/cli/install.sh", pipe: "bash", rel: ".local/bin/agy", opens: true },
  ];
  for (const each of runs) {
    test(`真用 sh 跑 ${each.agent} 那一段（curl 换成桩）：装到 ~/${each.rel}，${each.opens ? "接着打开它" : "不再打开"}，最后才有标记`, () => {
      const root = mkdtempSync(join(tmpdir(), "orbita-agent-install-"));
      try {
        const home = join(root, "home");
        const stub = join(root, "bin");
        mkdirSync(home, { recursive: true });
        mkdirSync(stub, { recursive: true });
        const installer = [
          "set -e",
          `mkdir -p "$(dirname "$HOME/${each.rel}")"`,
          `printf '#!/bin/sh\\necho opened\\n' > "$HOME/${each.rel}"`,
          `chmod +x "$HOME/${each.rel}"`,
          "echo installed",
        ].join("\n");
        writeFileSync(join(stub, "curl"), `#!/bin/sh\n[ "$*" = "-fsSL ${each.url}" ] || exit 9\ncat <<'EOS'\n${installer}\nEOS\n`);
        chmodSync(join(stub, "curl"), 0o755);
        const run = spawnSync("sh", ["-c", agentInstallRemote(each.agent, null, home)], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(run.stdout.trim().split("\n"), each.opens ? ["installed", "opened", AGENT_INSTALL_DONE] : ["installed", AGENT_INSTALL_DONE]);
        assert.match(agentInstallRemote(each.agent, null, home), new RegExp(`\\| ${each.pipe}${each.opens ? " &&" : ";"}`));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("安装脚本没装上时也打出标记：卡照样再查一次，看到的还是没有", () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-agent-install-"));
    try {
      const stub = join(root, "bin");
      mkdirSync(stub, { recursive: true });
      writeFileSync(join(stub, "curl"), "#!/bin/sh\nexit 22\n");
      chmodSync(join(stub, "curl"), 0o755);
      const run = spawnSync("sh", ["-c", agentInstallRemote("kimi", null, root)], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: root }, encoding: "utf8" });
      assert.equal(agentInstallEnded(run.stdout), true);
      assert.doesNotMatch(run.stdout, /opened/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("文案：说清是谁的账号", () => {
  test("缺 Claude Code：点名团队账号，说别的登录下装的不算，给两条路", () => {
    const say = zh.cloud.cards.say.noClaude("labbox", "orbita-1a2b3c4d");
    assert.match(say, /团队账号 orbita-1a2b3c4d/);
    assert.match(say, /你自己的登录下装的不算/);
    assert.match(say, /设置 › 模型服务/);
    assert.match(en.cloud.cards.say.noClaude("labbox", "orbita-1a2b3c4d"), /team account orbita-1a2b3c4d.*doesn't count.*Settings › Providers/s);
    assert.match(zh.cloud.cards.say.ownModel("labbox", "orbita-1a2b3c4d", "claude"), /不用做什么/);
    assert.doesNotMatch(zh.cloud.cards.say.ownModel("labbox", "orbita-1a2b3c4d", "claude"), /在终端里/);
    assert.doesNotMatch(en.cloud.cards.say.ownModel("labbox", "orbita-1a2b3c4d", "claude"), /in the terminal/);
    assert.equal(zh.cloud.cards.action.install, "装");
    assert.equal(en.cloud.cards.action.install, "Install");
  });

  test("账号那个问题下面一句：团队有自己的账号、和自己的登录分开、文件在它的家目录", () => {
    assert.equal(zh.cloud.teamAccount.explain, "团队在这台电脑上有一个自己的账号，和你自己的登录分开；团队的文件都放在这个账号的家目录里。");
    const step = readFileSync(new URL("./TeamAccountStep.tsx", import.meta.url), "utf8");
    assert.match(step, /<StepSay>\{w\.question\}<\/StepSay>\s*<StepSay>\{w\.explain\}<\/StepSay>\s*<div className="cl-name-pick">/);
  });
});
