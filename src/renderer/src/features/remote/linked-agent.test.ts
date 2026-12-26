import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderDto } from "@shared/provider";
import type { CloudProbe } from "../../../../shared/remote-setup.ts";
import { effectiveEnginePick, pickerProvidersOf } from "./remote-engine-pick.ts";
import { accountOfSsh, CLAUDE_INSTALL_DONE, claudeCodeKnownOf, claudeInstallEnded, claudeInstallRemote, linkedPickerPlan, noteClaudeCode } from "./linked-agent.ts";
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

const reachable = (claudePath: string | null): CloudProbe => ({
  reachable: true,
  me: null,
  people: [],
  home: "/home/orbita-1a2b3c4d",
  claudePath,
  python3: true,
  os: "linux",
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
    assert.match(chat, /linkedPickerPlan\(\{ providers: pickerProvidersOf\(usable\), claudeCode: claudeCodeThere, engine: engineNow \}\)/);
    assert.doesNotMatch(chat, /claudeCodeUsable: true/);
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
