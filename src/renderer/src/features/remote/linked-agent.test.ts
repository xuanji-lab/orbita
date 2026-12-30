import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderDto } from "@shared/provider";
import type { CloudOs, CloudProbe } from "../../../../shared/remote-setup.ts";
import { effectiveEnginePick, orbitaLevelFor, pickerProvidersOf } from "./remote-engine-pick.ts";
import { accountOfSsh, AGENT_INSTALL_DONE, agentInstallEnded, agentInstallRemote, agentSignInRemote, CLAUDE_INSTALL_ONLY, claudeCodeKnownOf, installerRun, linkedPickerPlan, linkedProbeStore, noteClaudeCode, runnerKnownOf } from "./linked-agent.ts";
import type { MenuItem } from "../../shell/Menu";
import { filterMenuItems } from "../../shell/menu-items.ts";
import { devBuildFailure, RUNNER_BUILD_COMMAND, showsInstallLine } from "./runner-install-store.ts";
import { sshSessionCommand } from "./terminal-command.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const keyed = {
  id: "north",
  displayName: "north",
  endpoint: { api: "openai-completions", baseUrl: "https://north.example.invalid/v1" },
  auth: { scheme: "api_key", hasSecret: true, masked: "sk-…" },
  models: { declared: [{ id: "north-a" }] },
} as ProviderDto;

const reachable = (claudePath: string | null, os: CloudOs = "linux"): Extract<CloudProbe, { reachable: true }> => ({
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
    assert.deepEqual(effectiveEnginePick({ stored: null, plan, providers: [keyed], session: null, levelFor: orbitaLevelFor([keyed], []) }), {
      kind: "orbita",
      choice: { providerId: "north", modelId: "north-a", thinkingLevel: "medium" },
    });
  });

  test("确知能用、还不知道：照旧列着，没选过的新会话是 Claude Code", () => {
    for (const claudeCode of [true, null]) {
      const plan = linkedPickerPlan({ providers: pickerProvidersOf([keyed]), claudeCode, engine: null });
      assert.equal(plan.claudeCode, true);
      assert.deepEqual(effectiveEnginePick({ stored: null, plan, providers: [keyed], session: null, levelFor: orbitaLevelFor([keyed], []) }), { kind: "claude-code" });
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
    const chat = readSource(new URL("./RemoteChat.tsx", import.meta.url));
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
    assert.equal(zh.picker.withheld["no-runner"]("mac-box").includes("mac-box"), true);
    assert.equal(en.picker.withheld["no-runner"]("mac-box").includes("mac-box"), true);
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

describe("选模型卡片：链接会话接上的那几份状态", () => {
  test("filterMenuItems：按 searchText 也搜得到，分隔线不算命中", () => {
    const rows: MenuItem[] = [{ id: "x", label: "Display", searchText: "hidden-id" }, { id: "r", label: "", rule: true }, { id: "y", label: "Other" }];
    assert.deepEqual(filterMenuItems(rows, "hidden").map((item) => item.label), ["Display"]);
  });

  test("连上时的整份探测按电脑名记，选模型卡片跟着它变；连不上的那次不改", () => {
    let calls = 0;
    const off = linkedProbeStore.subscribe(() => calls++);
    assert.equal(linkedProbeStore.get("probe-box"), null);
    const probe = reachable("/home/x/.local/bin/claude");
    noteClaudeCode("probe-box", probe);
    assert.equal(linkedProbeStore.get("probe-box"), probe);
    assert.equal(calls, 1);
    noteClaudeCode("probe-box", { reachable: false, reason: "timeout", detail: "" });
    assert.equal(linkedProbeStore.get("probe-box"), probe);
    assert.equal(calls, 1);
    off();
  });

  test("两节的旧菜单与「是菜单还是标记」都没了；RemoteChat 只经 LinkedPicker 选", () => {
    const agent = readSource(new URL("./linked-agent.ts", import.meta.url));
    assert.doesNotMatch(agent, /linkedEngineMenu|engineIsMenu/);
    const chat = readSource(new URL("./RemoteChat.tsx", import.meta.url));
    assert.doesNotMatch(chat, /EngineChooser|RemoteChoosers|ModelPickerMenu|remote-engine-marker/);
    assert.match(chat, /<LinkedPicker\b/);
    for (const words of [zh, en]) {
      assert.equal("sectionThere" in words.remoteAgent, false);
      assert.equal("withheld" in words.remoteAgent, false);
      assert.equal("locked" in words.remoteAgent, false);
      assert.equal(typeof words.picker.locked, "string");
    }
  });

  test("定高卡片按最高的那一档行量：排在最前的组头、单行行不把六行的卡片压矮", () => {
    const shell = readSource(new URL("../../shell/Menu.tsx", import.meta.url));
    assert.match(shell, /const rows = \[\.\.\.\(listRef\.current\?\.querySelectorAll<HTMLElement>\("button"\) \?\? \[\]\)\];/);
    assert.match(shell, /const rowHeight = Math\.max\(0, \.\.\.probes\.map\(/);
    assert.doesNotMatch(shell, /headItems|visibleHead/);
  });
});

describe("链接会话的输入栏：与本机输入栏同一个顺序，没有「发出去直接执行」", () => {
  const chat = readSource(new URL("./RemoteChat.tsx", import.meta.url));
  const bar = chat.slice(chat.indexOf("function RemoteBar("));
  test("先是电脑那一格，再是选模型卡片的芯片", () => {
    const marker = bar.indexOf('className="remote-marker"');
    const picker = bar.indexOf("{props.picker}");
    assert.ok(marker > 0 && picker > marker, "顺序：电脑 → 模型");
  });
  test("那句话和它的两条悬停说明都没了，字表里也删了；思考档芯片的样式跟着走了", () => {
    assert.doesNotMatch(chat, /autoExec|remote-autoexec/);
    const css = readSource(new URL("../../styles.css", import.meta.url));
    assert.doesNotMatch(css, /remote-autoexec|chip-think|remote-engine-/);
    assert.match(css, /\.remote-bar \{\s*display: contents;\s*\}/);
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
    assert.equal(
      remote,
      "if { orbita_t=$(mktemp /tmp/orbita-install.XXXXXX) && curl -fsSL https://claude.ai/install.sh -o $orbita_t && bash $orbita_t; orbita_s=$?; [ -z $orbita_t ] || rm -f $orbita_t; [ $orbita_s -eq 0 ]; }; " +
        "then ~/.local/bin/claude || case $? in 126|127) false ;; esac; else false; fi && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)",
    );
    assert.doesNotMatch(remote, /sudo/);
    assert.equal(agentInstallRemote("claude-code", "/home/orbita-1a2b3c4d/.claude", "/home/orbita-1a2b3c4d"), remote);
    assert.match(agentInstallRemote("claude-code", "/srv/team/.claude", "/home/orbita-1a2b3c4d"), /; then CLAUDE_CONFIG_DIR=\/srv\/team\/\.claude ~\/\.local\/bin\/claude \|\| /);
  });

  test("守门：经 installerRun 拼的安装命令（四家的 agentInstallRemote、CLAUDE_INSTALL_ONLY）都不经管道交给 shell——只看这两处拼出来的；别处手写的命令（技能正文由下面一条比对、界面文案、e2e、scripts 里的说明注释）它看不到", () => {
    for (const agent of ["claude-code", "codex", "kimi", "antigravity"] as const) assert.doesNotMatch(agentInstallRemote(agent, null, null), /\|\s*(ba|z|da)?sh\b/, `${agent}：下载不经管道交给 shell`);
    assert.doesNotMatch(CLAUDE_INSTALL_ONLY, /\|\s*(ba|z|da)?sh\b/);
  });

  test("另外三家：各自官方的那一行；Kimi、Antigravity 装好后打开它装到的那个命令，Codex 的安装脚本自己问，不再打开第二次；登录目录与它们无关", () => {
    assert.equal(agentInstallRemote("codex", null, null), `${installerRun("codex")} && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)`);
    assert.match(installerRun("codex"), / -o \$orbita_t && sh \$orbita_t; /);
    assert.equal(agentInstallRemote("kimi", null, null), `if ${installerRun("kimi")}; then ~/.kimi-code/bin/kimi || case $? in 126|127) false ;; esac; else false; fi && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)`);
    assert.equal(agentInstallRemote("antigravity", null, null), `if ${installerRun("antigravity")}; then ~/.local/bin/agy || case $? in 126|127) false ;; esac; else false; fi && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)`);
    assert.equal(agentInstallRemote("codex", "/srv/team/.claude", "/home/x"), agentInstallRemote("codex", null, null));
    for (const agent of ["kimi", "antigravity"] as const) {
      assert.equal(agentInstallRemote(agent, "/srv/team/.claude", "/home/x"), agentInstallRemote(agent, null, null));
      assert.doesNotMatch(agentInstallRemote(agent, "/srv/team/.claude", "/home/x"), /CLAUDE_CONFIG_DIR/);
    }
    for (const agent of ["claude-code", "codex", "kimi", "antigravity"] as const) assert.doesNotMatch(agentInstallRemote(agent, null, null), /sudo/);
  });

  test("守门：标记只由 marked() 打——完成与「停了」各一处，凡是打开那一步都包在 marked() 里，别的源码不自己拼标记", () => {
    const source = readSource(new URL("./linked-agent.ts", import.meta.url));
    assert.equal(source.split("${MARK}").length - 1, 1, "完成标记只在 marked() 里打");
    assert.equal(source.split("${STOPPED}").length - 1, 1, "「停了」只在 marked() 里打");
    const opens = source.split("\n").filter((line) => line.includes("openThenMark(") && !line.includes("function openThenMark"));
    assert.ok(opens.length >= 2, "装和登录两处都要打开");
    for (const line of opens) assert.match(line, /marked\(/, `打开那一步不经 marked()：${line.trim()}`);
    const returns = source.split("\n").filter((line) => /^\s*(if \(.*\) )?return .*\$\{script\}|^\s*(if \(.*\) )?return .*\bscript\b/.test(line));
    for (const line of returns) assert.match(line, /marked\(/, `安装那一行不经 marked()：${line.trim()}`);
    for (const file of ["./AgentPicker.tsx", "./AgentsPanel.tsx", "./agent-choices.ts", "./terminal-command.ts", "./JoinCloudComputer.tsx", "./CloudSettings.tsx"]) {
      assert.doesNotMatch(readSource(new URL(file, import.meta.url)), /orbita-agent-install-|\$\(echo (done|stopped)\)/, file);
    }
  });

  test("「问璇玑」经 linked_run 跑的只是 Claude Code 那一段安装；互联技能里写给模型的是同一段", () => {
    assert.equal(CLAUDE_INSTALL_ONLY, installerRun("claude-code"));
    const skill = readSource(new URL("../../../../../resources/builtin-plugins/interconnect/skills/interconnect/SKILL.md", import.meta.url));
    assert.ok(skill.includes(`\n${CLAUDE_INSTALL_ONLY}\n`), "SKILL.md 里的安装那一行与 CLAUDE_INSTALL_ONLY 不一样");
    assert.doesNotMatch(skill, /install\.sh \| bash/);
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
    assert.equal(agentInstallEnded("orbita-agent-install-stopped\r\n"), true);
    assert.equal(agentInstallEnded("$ echo orbita-agent-install-stopped\r\n"), false);
  });

  test("一行里只是夹着标记（提示符、折行的回显）不算结束；带颜色、整行就是标记的才算", () => {
    assert.equal(agentInstallEnded(`orbita-1a2b3c4d@labbox:~$ echo ${AGENT_INSTALL_DONE}\r\n`), false);
    assert.equal(agentInstallEnded(`> ${AGENT_INSTALL_DONE}\r\n`), false);
    assert.equal(agentInstallEnded(`${AGENT_INSTALL_DONE}'\r\n`), false);
    assert.equal(agentInstallEnded(`xx${AGENT_INSTALL_DONE}\n`), false);
    assert.equal(agentInstallEnded(`\x1b[1;32m${AGENT_INSTALL_DONE}\x1b[0m\r\n`), true);
    assert.equal(agentInstallEnded(`  ${AGENT_INSTALL_DONE}  \n`), true);
  });

  /**
   * 桩 curl：只认 `curl -fsSL <url> -o <file>`；exitCode 非零时像 curl -f 那样什么都不写、以它退出，
   * 否则把 installer 写进 <file>
   */
  function curlStub(dir: string, url: string, installer: string, exitCode = 0): void {
    const body = exitCode !== 0 ? `exit ${String(exitCode)}` : `cat > "$4" <<'EOS'\n${installer}\nEOS`;
    writeFileSync(join(dir, "curl"), `#!/bin/sh\n[ "$1" = -fsSL ] && [ "$2" = "${url}" ] && [ "$3" = -o ] || exit 9\n${body}\n`);
    chmodSync(join(dir, "curl"), 0o755);
  }

  const STOPPED_LINE = "orbita-agent-install-stopped";
  /** 输出里整行就是标记的那几行 */
  const marksIn = (stdout: string): string[] => stdout.split("\n").map((line) => line.trim()).filter((line) => line === AGENT_INSTALL_DONE || line === STOPPED_LINE);

  const runs: { agent: "claude-code" | "codex" | "kimi" | "antigravity"; url: string; pipe: string; rel: string; opens: boolean }[] = [
    { agent: "claude-code", url: "https://claude.ai/install.sh", pipe: "bash", rel: ".local/bin/claude", opens: true },
    { agent: "codex", url: "https://chatgpt.com/codex/install.sh", pipe: "sh", rel: ".local/bin/codex", opens: false },
    { agent: "kimi", url: "https://code.kimi.ai/kimi-code/install.sh", pipe: "bash", rel: ".kimi-code/bin/kimi", opens: true },
    { agent: "antigravity", url: "https://antigravity.google/cli/install.sh", pipe: "bash", rel: ".local/bin/agy", opens: true },
  ];
  for (const each of runs) {
    test(`真用 sh 跑 ${each.agent} 那一段（curl 换成桩）：装到 ~/${each.rel}，${each.opens ? "接着打开它" : "不再打开"}，最后才有标记`, { skip: process.platform === "win32" }, () => {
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
        curlStub(stub, each.url, installer);
        const run = spawnSync("sh", ["-c", agentInstallRemote(each.agent, null, home)], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(run.stdout.trim().split("\n"), each.opens ? ["installed", "opened", AGENT_INSTALL_DONE] : ["installed", AGENT_INSTALL_DONE]);
        assert.ok(agentInstallRemote(each.agent, null, home).includes(` && ${each.pipe} $orbita_t; `));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("下载没成（curl 22）：要打开的那个不在，不打完成标记、打「停了」让卡再查；Codex 没有打开那一步，也打「停了」", { skip: process.platform === "win32" }, () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-agent-install-"));
    try {
      const stub = join(root, "bin");
      mkdirSync(stub, { recursive: true });
      writeFileSync(join(stub, "curl"), "#!/bin/sh\nexit 22\n");
      chmodSync(join(stub, "curl"), 0o755);
      const run = spawnSync("sh", ["-c", agentInstallRemote("kimi", null, root)], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: root }, encoding: "utf8" });
      assert.deepEqual(marksIn(run.stdout), [STOPPED_LINE]);
      assert.equal(agentInstallEnded(run.stdout), true);
      assert.doesNotMatch(run.stdout, /opened/);
      const codex = spawnSync("sh", ["-c", agentInstallRemote("codex", null, root)], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: root }, encoding: "utf8" });
      assert.deepEqual(marksIn(codex.stdout), [STOPPED_LINE]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("安装脚本自己非零退出：四家都不打完成标记、不打开，打「停了」让卡再查一次", { skip: process.platform === "win32" }, () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-agent-install-"));
    try {
      for (const each of runs) {
        const home = join(root, "team home", each.agent);
        mkdirSync(home, { recursive: true });
        const stub = join(root, `${each.agent}-bin`);
        mkdirSync(stub, { recursive: true });
        const installer = ["set -e", `mkdir -p "$(dirname "$HOME/${each.rel}")"`, `printf '#!/bin/sh\\necho opened\\n' > "$HOME/${each.rel}"`, `chmod +x "$HOME/${each.rel}"`, "echo broke", "exit 1"].join("\n");
        curlStub(stub, each.url, installer);
        for (const shell of ["sh", "bash"]) {
          const run = spawnSync(shell, ["-c", agentInstallRemote(each.agent, null, home)], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
          assert.deepEqual(run.stdout.trim().split("\n"), ["broke", STOPPED_LINE], `${each.agent} ${shell}: ${run.stdout}`);
          assert.equal(agentInstallEnded(run.stdout), true, each.agent);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const SHELLS = ["sh", "dash", "bash", "zsh"].filter((shell) => spawnSync(shell, ["-c", "exit 0"]).status === 0);

  test("每一家、每种 shell：下载失败（curl 22）、下载成了安装脚本退出 1、两步都成——只有最后一种打完成标记；临时文件跑完就删", { skip: process.platform === "win32" }, () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-agent-install-"));
    try {
      const cases = [
        { name: "curl 22", curl: 22, installerExit: 0, mark: STOPPED_LINE },
        { name: "installer 1", curl: 0, installerExit: 1, mark: STOPPED_LINE },
        { name: "both 0", curl: 0, installerExit: 0, mark: AGENT_INSTALL_DONE },
      ];
      for (const each of runs) {
        for (const shape of cases) {
          for (const shell of SHELLS) {
            const home = join(root, `${each.agent}-${String(shape.curl)}-${String(shape.installerExit)}-${shell}`);
            const stub = join(home, "stub");
            mkdirSync(stub, { recursive: true });
            const installer = [`echo "$0" > "$HOME/installer-was"`, `mkdir -p "$(dirname "$HOME/${each.rel}")"`, `printf '#!/bin/sh\\necho opened\\n' > "$HOME/${each.rel}"`, `chmod +x "$HOME/${each.rel}"`, `exit ${String(shape.installerExit)}`].join("\n");
            curlStub(stub, each.url, installer, shape.curl);
            const env = { PATH: `${stub}:/usr/bin:/bin`, HOME: home };
            const run = spawnSync(shell, ["-c", agentInstallRemote(each.agent, null, home)], { env, encoding: "utf8" });
            const what = `${each.agent} ${shape.name} ${shell}: ${run.stdout} ${run.stderr}`;
            assert.deepEqual(marksIn(run.stdout), [shape.mark], what);
            if (shape.curl === 0) {
              const used = spawnSync("cat", [join(home, "installer-was")], { encoding: "utf8" }).stdout.trim();
              assert.match(used, /^\/tmp\/orbita-install\./, what);
              assert.equal(existsSync(used), false, `${what}: the downloaded installer was left behind`);
            }
            if (each.agent === "claude-code") {
              const only = spawnSync(shell, ["-c", CLAUDE_INSTALL_ONLY], { env, encoding: "utf8" });
              assert.equal(only.status === 0, shape.mark === AGENT_INSTALL_DONE, `CLAUDE_INSTALL_ONLY ${what}`);
            }
          }
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** 桩 curl：交出一段把 rel 装成「打印 opened、以 exitCode 退出」的安装脚本；installs=false 时安装脚本说装好了却什么都没放 */
  function benchWith(root: string, url: string, rel: string, options: { installs?: boolean; exitCode?: number } = {}): string {
    const stub = join(root, "bin");
    mkdirSync(stub, { recursive: true });
    const installer =
      options.installs === false
        ? "echo installed"
        : ["set -e", `mkdir -p "$(dirname "$HOME/${rel}")"`, `printf '#!/bin/sh\\necho opened\\nexit ${String(options.exitCode ?? 0)}\\n' > "$HOME/${rel}"`, `chmod +x "$HOME/${rel}"`, "echo installed"].join("\n");
    curlStub(stub, url, installer);
    return stub;
  }

  for (const name of ["team home", "家目录-é"]) {
    test(`家目录是「${name}」：装完照样打开它、最后才有标记（sh 与 bash 都是）；cmd 那一层也包得住`, { skip: process.platform === "win32" }, () => {
      const root = mkdtempSync(join(tmpdir(), "orbita-agent-install-"));
      try {
        for (const each of runs.filter((run) => run.opens)) {
          const home = join(root, name, each.agent);
          mkdirSync(home, { recursive: true });
          const stub = benchWith(join(root, each.agent), each.url, each.rel);
          const remote = agentInstallRemote(each.agent, each.agent === "claude-code" ? "/srv/team/.claude" : null, home);
          for (const shell of ["sh", "bash"]) {
            const run = spawnSync(shell, ["-c", remote], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
            assert.deepEqual(run.stdout.trim().split("\n"), ["installed", "opened", AGENT_INSTALL_DONE], `${each.agent} ${shell}: ${run.stderr}`);
          }
          assert.ok(sshSessionCommand("orbita-1a2b3c4d@labbox", "cmd", remote) !== null, each.agent);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("装好了却打不开（不在它说的位置）：不打完成标记、打「停了」，人看得到那句报错；打开后它自己非零退出：照样打标记", { skip: process.platform === "win32" }, () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-agent-install-"));
    try {
      for (const each of runs.filter((run) => run.opens)) {
        const home = join(root, "home dir", each.agent);
        mkdirSync(home, { recursive: true });
        const missing = benchWith(join(root, `${each.agent}-missing`), each.url, each.rel, { installs: false });
        const gone = spawnSync("sh", ["-c", agentInstallRemote(each.agent, null, home)], { env: { PATH: `${missing}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
        assert.deepEqual(marksIn(gone.stdout), [STOPPED_LINE], `${each.agent}: ${gone.stdout}`);
        assert.match(gone.stdout, /installed/);
        assert.notEqual(gone.stderr.trim(), "", each.agent);
        const failing = benchWith(join(root, `${each.agent}-exit`), each.url, each.rel, { exitCode: 3 });
        const quit = spawnSync("sh", ["-c", agentInstallRemote(each.agent, null, home)], { env: { PATH: `${failing}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
        assert.deepEqual(quit.stdout.trim().split("\n"), ["installed", "opened", AGENT_INSTALL_DONE], each.agent);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("只为登录打开那一个：在就打开、退出后打完成标记；路径上没有它（被删了）只打「停了」", { skip: process.platform === "win32" }, () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-agent-install-"));
    try {
      const home = join(root, "home é");
      const path = join(home, ".local", "bin", "claude");
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      writeFileSync(path, "#!/bin/sh\necho opened\n");
      chmodSync(path, 0o755);
      const env = { PATH: "/usr/bin:/bin", HOME: home };
      const there = spawnSync("sh", ["-c", agentSignInRemote("claude-code", path, null, home, "it's")], { env, encoding: "utf8" });
      assert.deepEqual(there.stdout.trim().split("\n"), ["it's", "opened", AGENT_INSTALL_DONE]);
      rmSync(path);
      const gone = spawnSync("sh", ["-c", agentSignInRemote("claude-code", path, null, home)], { env, encoding: "utf8" });
      assert.deepEqual(marksIn(gone.stdout), [STOPPED_LINE], gone.stdout);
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
    const step = readSource(new URL("./TeamAccountStep.tsx", import.meta.url));
    assert.match(step, /<StepSay>\{w\.question\}<\/StepSay>\s*<StepSay>\{w\.explain\}<\/StepSay>\s*<div className="cl-name-pick">/);
  });
});
