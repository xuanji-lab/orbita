import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderDto } from "@shared/provider";
import type { CloudOs, CloudProbe } from "../../../../shared/remote-setup.ts";
import { effectiveEnginePick, pickerProvidersOf } from "./remote-engine-pick.ts";
import { accountOfSsh, CLAUDE_INSTALL_DONE, claudeCodeKnownOf, claudeInstallEnded, claudeInstallRemote, linkedEngineMenu, linkedPickerPlan, noteClaudeCode, runnerKnownOf } from "./linked-agent.ts";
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
  const menu = (engine: "claude-code" | "orbita" | null, words = zh.remoteAgent, claudeCode: boolean | null = true) => {
    const picked: string[] = [];
    const items = linkedEngineMenu({
      plan: linkedPickerPlan({ providers: pickerProvidersOf([keyed, second]), claudeCode, engine }),
      host: "gpubox",
      words,
      claudeCodeChecked: engine === "claude-code",
      onClaudeCode: () => picked.push("claude-code"),
      mine,
    });
    return { items, picked };
  };
  const outline = (items: readonly MenuItem[]) => items.map((item) => (item.header === true ? `# ${item.label}` : item.label));

  test("新会话：先是「gpubox 上的」Claude Code（行里不再写电脑名），再是「我的服务」，各带组头", () => {
    const { items, picked } = menu(null);
    assert.deepEqual(outline(items), ["# gpubox 上的", "Claude Code", "# 我的服务", "North A", "South B"]);
    assert.equal(items.filter((item) => item.header === true).every((item) => item.onSelect === undefined), true);
    items.find((item) => item.id === "claude-code")?.onSelect?.();
    assert.deepEqual(picked, ["claude-code"]);
    assert.deepEqual(outline(menu(null, en.remoteAgent).items), ["# On gpubox", "Claude Code", "# Your own services", "North A", "South B"]);
  });

  test("空的那一节连组头都不出：确知没有 Claude Code 只剩我的服务；一家都用不了只剩 Claude Code", () => {
    assert.deepEqual(outline(menu(null, zh.remoteAgent, false).items), ["# 我的服务", "North A", "South B"]);
    const none = linkedEngineMenu({
      plan: linkedPickerPlan({ providers: [], claudeCode: true, engine: null }),
      host: "gpubox",
      words: zh.remoteAgent,
      claudeCodeChecked: true,
      onClaudeCode: () => undefined,
      mine: [],
    });
    assert.deepEqual(outline(none), ["# gpubox 上的", "Claude Code"]);
  });

  test("发过第一句之后只列那一边：Claude Code 跑的只有它那一行，我的服务跑的只有我的模型，另一边的组头不出", () => {
    const cc = menu("claude-code").items;
    assert.deepEqual(outline(cc), ["# gpubox 上的", "Claude Code"]);
    assert.equal(cc.find((item) => item.id === "claude-code")?.checked, true);
    assert.deepEqual(outline(menu("orbita").items), ["# 我的服务", "North A", "South B"]);
  });

  test("搜索两节一起筛；一节筛空了，它的组头跟着没", () => {
    const { items } = menu(null);
    assert.deepEqual(outline(filterMenuItems(items, "south")), ["# 我的服务", "South B"]);
    assert.deepEqual(outline(filterMenuItems(items, "claude")), ["# gpubox 上的", "Claude Code"]);
    assert.deepEqual(outline(filterMenuItems(items, "a")), ["# gpubox 上的", "Claude Code", "# 我的服务", "North A"]);
    assert.deepEqual(filterMenuItems(items, "nothing-here"), []);
    assert.deepEqual(filterMenuItems(items, ""), items);
  });

  test("组头的字：zh 是纯中文、贴着拉丁字母的一侧空一格；RemoteChat 经这里排菜单，不再拼「Claude Code · 电脑名」", () => {
    assert.equal(zh.remoteAgent.sectionThere("gpubox"), "gpubox 上的");
    assert.equal(zh.remoteAgent.sectionThere("实验室"), "实验室上的");
    assert.equal(zh.remoteAgent.sectionMine, "我的服务");
    const chat = readFileSync(new URL("./RemoteChat.tsx", import.meta.url), "utf8");
    assert.match(chat, /arrange=\{\(rows\) =>\s*linkedEngineMenu\(\{/);
    assert.doesNotMatch(chat, /claudeCodeItem|leading=\{leading\}/);
    const picker = readFileSync(new URL("../settings/model-menu.tsx", import.meta.url), "utf8");
    assert.match(picker, /props\.arrange !== undefined \? props\.arrange\(rows\)/);
    assert.match(picker, /items=\{withLeading\(visible\)\}/);
    assert.match(picker, /widthItems=\{isCard \? withLeading\(all\) : undefined\}/);
  });

  test("定高卡片按最高的那一档行量：排在最前的组头、单行行不把六行的卡片压矮", () => {
    const menu = readFileSync(new URL("../../shell/Menu.tsx", import.meta.url), "utf8");
    assert.match(menu, /const rows = \[\.\.\.\(listRef\.current\?\.querySelectorAll<HTMLElement>\("button"\) \?\? \[\]\)\];/);
    assert.match(menu, /const rowHeight = Math\.max\(0, \.\.\.probes\.map\(/);
    assert.doesNotMatch(menu, /listRef\.current\?\.querySelector<HTMLElement>\("button"\) \?\?/);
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

describe("在终端里装 Claude Code", () => {
  test("官方安装脚本、不用 sudo，装好后打开 ~/.local/bin/claude，最后打出标记", () => {
    const remote = claudeInstallRemote(null, "/home/orbita-1a2b3c4d");
    assert.equal(remote, "curl -fsSL https://claude.ai/install.sh | bash && $HOME/.local/bin/claude; echo orbita-claude-install-$(echo done)");
    assert.doesNotMatch(remote, /sudo/);
    assert.equal(claudeInstallRemote("/home/orbita-1a2b3c4d/.claude", "/home/orbita-1a2b3c4d"), remote);
    assert.match(claudeInstallRemote("/srv/team/.claude", "/home/orbita-1a2b3c4d"), /&& CLAUDE_CONFIG_DIR=\/srv\/team\/\.claude \$HOME\/\.local\/bin\/claude;/);
  });

  test("三种 shell 都拼得出 ssh -t 那一行，以团队账号登进去", () => {
    const remote = claudeInstallRemote(null, null);
    assert.equal(sshSessionCommand("orbita-1a2b3c4d@labbox", "posix", remote), `ssh -t -- orbita-1a2b3c4d@labbox '${remote}'`);
    assert.equal(sshSessionCommand("orbita-1a2b3c4d@labbox", "powershell", remote), `ssh -t -- orbita-1a2b3c4d@labbox '${remote}'`);
    assert.equal(sshSessionCommand("orbita-1a2b3c4d@labbox", "cmd", remote), `ssh -t -- orbita-1a2b3c4d@labbox "${remote}"`);
  });

  test("标记只认跑出来的那一行：终端回显的命令行、半截都不算；带颜色码、\\r\\n 照认", () => {
    const remote = claudeInstallRemote(null, null);
    assert.equal(claudeInstallEnded(`$ ssh -t -- orbita-1a2b3c4d@labbox '${remote}'\r\n`), false);
    assert.equal(claudeInstallEnded("orbita-claude-install-do"), false);
    assert.equal(claudeInstallEnded(`Login successful\r\n${CLAUDE_INSTALL_DONE}\r\n`), true);
    assert.equal(claudeInstallEnded(`\x1b[0m${CLAUDE_INSTALL_DONE}\x1b[K\r\n`), true);
  });

  test("一行里只是夹着标记（提示符、折行的回显）不算结束；带颜色、整行就是标记的才算", () => {
    assert.equal(claudeInstallEnded(`orbita-1a2b3c4d@labbox:~$ echo ${CLAUDE_INSTALL_DONE}\r\n`), false);
    assert.equal(claudeInstallEnded(`> ${CLAUDE_INSTALL_DONE}\r\n`), false);
    assert.equal(claudeInstallEnded(`${CLAUDE_INSTALL_DONE}'\r\n`), false);
    assert.equal(claudeInstallEnded(`xx${CLAUDE_INSTALL_DONE}\n`), false);
    assert.equal(claudeInstallEnded(`\x1b[1;32m${CLAUDE_INSTALL_DONE}\x1b[0m\r\n`), true);
    assert.equal(claudeInstallEnded(`  ${CLAUDE_INSTALL_DONE}  \n`), true);
  });

  test("真用 sh 跑那一段（curl 换成桩）：装到 ~/.local/bin/claude 的链接，接着打开它，最后才有标记", () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-claude-install-"));
    try {
      const home = join(root, "home");
      const stub = join(root, "bin");
      mkdirSync(home, { recursive: true });
      mkdirSync(stub, { recursive: true });
      const installer = [
        "set -e",
        'mkdir -p "$HOME/.local/share/claude/versions" "$HOME/.local/bin"',
        `printf '#!/bin/sh\\necho claude-opened\\n' > "$HOME/.local/share/claude/versions/9.9.9"`,
        'chmod +x "$HOME/.local/share/claude/versions/9.9.9"',
        'ln -sf "$HOME/.local/share/claude/versions/9.9.9" "$HOME/.local/bin/claude"',
        "echo installed",
      ].join("\n");
      writeFileSync(join(stub, "curl"), `#!/bin/sh\n[ "$*" = "-fsSL https://claude.ai/install.sh" ] || exit 9\ncat <<'EOS'\n${installer}\nEOS\n`);
      chmodSync(join(stub, "curl"), 0o755);
      const run = spawnSync("sh", ["-c", claudeInstallRemote(null, home)], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.stdout.trim().split("\n"), ["installed", "claude-opened", CLAUDE_INSTALL_DONE]);
      assert.equal(claudeInstallEnded(run.stdout), true);

    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("installer 没装上时也打出标记：卡照样再查一次，看到的还是没有", () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-claude-install-"));
    try {
      const stub = join(root, "bin");
      mkdirSync(stub, { recursive: true });
      writeFileSync(join(stub, "curl"), "#!/bin/sh\nexit 22\n");
      chmodSync(join(stub, "curl"), 0o755);
      const run = spawnSync("sh", ["-c", claudeInstallRemote(null, root)], { env: { PATH: `${stub}:/usr/bin:/bin`, HOME: root }, encoding: "utf8" });
      assert.equal(claudeInstallEnded(run.stdout), true);
      assert.doesNotMatch(run.stdout, /claude-opened/);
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
    assert.equal(zh.cloud.cards.action.installClaude, "在终端里装 Claude Code");
    assert.equal(en.cloud.cards.action.installClaude, "Install Claude Code in the terminal");
  });

  test("账号那个问题下面一句：团队有自己的账号、和自己的登录分开、文件在它的家目录", () => {
    assert.equal(zh.cloud.teamAccount.explain, "团队在这台电脑上有一个自己的账号，和你自己的登录分开；团队的文件都放在这个账号的家目录里。");
    const step = readFileSync(new URL("./TeamAccountStep.tsx", import.meta.url), "utf8");
    assert.match(step, /<StepSay>\{w\.question\}<\/StepSay>\s*<StepSay>\{w\.explain\}<\/StepSay>\s*<div className="cl-name-pick">/);
  });
});
