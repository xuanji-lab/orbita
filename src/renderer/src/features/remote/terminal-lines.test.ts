import { ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { childEnv } from "../../../../shared/test-env.test-util.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { fitsTerminalLines, inputBytesOf, longestLineBytes, TERMINAL_LINE_MAX } from "../terminal/terminal-input.ts";
import { agentTerminalRemote } from "./agent-choices.ts";
import { agentInstallRemote, agentSignInRemote, type PresetAgent } from "./linked-agent.ts";
import { passwordOffTerminal, type RelayNeed } from "./relay-setup.ts";
import { passwordOffRemote, relayPrepareCommand, relayPrepareScript } from "./relay-prepare.ts";
import { relayTunnelRemote } from "./relay-steps.ts";
import { loopbackAuthCommand, relayKeyCommand, relayTunnelCommand, relayTunnelFull, tailscalePingCommand } from "./route-guide.ts";
import { retentionCommand } from "./setup-guide.ts";
import { teamAccountCommand, teamAccountScript } from "./team-account.ts";
import { claudeLoginRemote, passwordKeyCommand, setTerminalOwnKey, sshSessionCommand, type ShellKind } from "./terminal-command.ts";

function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** parsePublicKey 收得下的最长一行：16 KB 以内的 ssh-rsa，加 100 个字的注释 */
function longestKey(): string {
  const comment = "c".repeat(100);
  let modulus = 12_000;
  let line = "";
  for (;;) {
    const body = Buffer.concat([field(Buffer.from("ssh-rsa")), field(Buffer.from([1, 0, 1])), field(Buffer.alloc(modulus, 0x5a))]).toString("base64");
    const next = `ssh-rsa ${body} ${comment}`;
    if (next.length > 16 * 1024) return line;
    line = next;
    modulus += 3;
  }
}

const KEY = longestKey();
/** parseSshAddress 收得下的最长地址（255 个字） */
const SSH = `${"u".repeat(32)}@${"h".repeat(255 - 33 - 6)}:65535`;
const ACCOUNT = "a".repeat(32);
const HOST = "h".repeat(200);
const LONG_PATH = `/${"p".repeat(1023)}`;
const SHELLS: readonly ShellKind[] = ["posix", "powershell", "cmd"];
const LANGS = [
  ["en", en],
  ["zh", zh],
] as const;
const AGENTS: readonly PresetAgent[] = ["claude-code", "codex", "kimi", "antigravity"];
/** 开发版自己一把钥匙时 ssh 前面多出 -i 那一段：macOS 上 Application Support 底下的路径 */
const OWN_KEY = "/Users/someone-with-a-long-name/Library/Application Support/Orbita Dev/remote/own-ssh-key/id_ed25519";

interface Built {
  site: string;
  text: string | null;
  /** 这一条不该因为太长而没有：posix、PowerShell 都得有 */
  needed: boolean;
}

/** 每一处交给终端、或给人复制去终端里贴的命令：长到它们能长的样子 */
function everyCommand(shell: ShellKind, m: typeof en): Built[] {
  const typed = (site: string, text: string | null): Built => ({ site, text, needed: shell !== "cmd" });
  const prepare = relayPrepareScript({ account: ACCOUNT, port: 65535, sshPort: 22, publicKey: KEY }, m.cloud.relayPrepare);
  const team = teamAccountScript({ teamId: "tm-0123456789abcdef", publicKey: KEY }, m.cloud.teamAccount.script);
  ok(prepare !== null && team !== null);
  const off: Extract<RelayNeed, { kind: "password-off" }> = { kind: "password-off", command: passwordOffRemote(m.cloud.passwordOff), login: SSH };
  const target = { relay: { host: HOST, port: 65535, account: ACCOUNT }, relaySshPort: 65535, sshdPort: 65535 };
  const hint = m.cloud.agentsTab.switchHint["claude-code"] ?? null;
  return [
    typed("JoinCloudComputer AdmitStep：passwordKeyCommand", passwordKeyCommand(SSH, KEY, shell)),
    typed("JoinCloudComputer / AgentsPanel：sshSessionCommand", sshSessionCommand(SSH, shell)),
    typed("JoinCloudComputer / CloudSettings：claudeLoginRemote", sshSessionCommand(SSH, shell, claudeLoginRemote(LONG_PATH, LONG_PATH, "/home/u"))),
    ...AGENTS.map((agent) => typed(`AgentPicker：${agent}`, sshSessionCommand(SSH, shell, agentTerminalRemote(agent, LONG_PATH, "/home/u") ?? null))),
    ...AGENTS.map((agent) => typed(`AgentsPanel 更新：${agent}`, sshSessionCommand(SSH, shell, agentInstallRemote(agent, LONG_PATH, "/home/u")))),
    ...AGENTS.map((agent) => typed(`AgentsPanel 登录：${agent}`, sshSessionCommand(SSH, shell, agentSignInRemote(agent, LONG_PATH, LONG_PATH, "/home/u", hint)))),
    typed("RelaySteps 关密码：passwordOffTerminal", passwordOffTerminal(off, shell)),
    typed("RelaySteps 查密码：loopbackAuthCommand", sshSessionCommand(SSH, shell, loopbackAuthCommand(65535))),
    typed("RelaySteps 生成钥匙：relayKeyCommand", sshSessionCommand(SSH, shell, relayKeyCommand())),
    typed("RelaySteps 手跑转发：relayTunnelRemote", sshSessionCommand(SSH, shell, relayTunnelRemote(target, true))),
    typed("RelaySteps 手跑转发（不常驻）：relayTunnelRemote", sshSessionCommand(SSH, shell, relayTunnelRemote(target, false))),
    typed("RelaySteps 配中转站：relayPrepareCommand", relayPrepareCommand({ account: ACCOUNT, host: HOST }, 65535, prepare, shell)),
    typed("TeamAccountStep：teamAccountCommand", teamAccountCommand({ user: "u".repeat(32), host: HOST, port: 65535 }, team, shell)),
    { site: "RelaySteps 复制：relayTunnelFull", text: relayTunnelFull(target.relay, 65535, 65535, "linux"), needed: true },
    { site: "RelaySteps 复制（不是 Linux、装不了常驻）：relayTunnelFull", text: relayTunnelFull(target.relay, 65535, 65535, "macos"), needed: true },
    { site: "RelaySteps 复制：relayTunnelCommand", text: relayTunnelCommand(target.relay, 65535, 65535), needed: true },
    { site: "RelaySteps 复制：relayKeyCommand", text: relayKeyCommand(), needed: true },
    { site: "RetentionDetail 复制（默认目录）：retentionCommand", text: retentionCommand("default"), needed: true },
    { site: "RetentionDetail 复制：retentionCommand", text: retentionCommand({ dir: `/${"d".repeat(255)}`, home: "/home/u" }), needed: true },
    { site: "RouteGuide 复制：tailscalePingCommand", text: tailscalePingCommand(`u@${"h".repeat(200)}`), needed: true },
  ];
}

describe("交给终端、复制去终端的每一条：每一行都在 TERMINAL_LINE_MAX 之内", () => {
  for (const ownKey of [null, OWN_KEY]) {
    for (const [lang, m] of LANGS) {
      for (const shell of SHELLS) {
        it(`${lang} · ${shell}${ownKey === null ? "" : " · 自己一把钥匙"}：最长的账号、地址、公钥、路径`, () => {
          setTerminalOwnKey(ownKey);
          try {
            for (const built of everyCommand(shell, m)) {
              if (built.needed) ok(built.text !== null, `${built.site} 没出命令`);
              if (built.text === null) continue;
              ok(fitsTerminalLines(built.text), `${built.site}：最长一行 ${String(longestLineBytes(built.text))} 字节`);
            }
          } finally {
            setTerminalOwnKey(null);
          }
        });
      }
    }
  }

  it("上限在 macOS 一行的硬上限 1024 字节之下", () => {
    ok(TERMINAL_LINE_MAX < 1024);
  });

  it("交到终端那一刻：哪一行超了就整条不贴、不回车；空的也不贴（以后新加的命令绕过了拼法，也到不了半截）", () => {
    strictEqual(inputBytesOf({ text: `ssh host '${"x".repeat(TERMINAL_LINE_MAX)}'`, run: true }, "zsh"), null);
    strictEqual(inputBytesOf({ text: `ok\n${"x".repeat(TERMINAL_LINE_MAX + 1)}`, run: true }, "zsh"), null);
    strictEqual(inputBytesOf({ text: "", run: true }, "zsh"), null);
    strictEqual(inputBytesOf({ text: () => "", run: true }, "pwsh"), null);
    const long = `${"x".repeat(TERMINAL_LINE_MAX)}\n`.repeat(20);
    strictEqual(inputBytesOf({ text: long, run: true }, "zsh")?.paste, long);
    strictEqual(inputBytesOf({ text: "汉".repeat(Math.floor(TERMINAL_LINE_MAX / 3) + 1) }, "zsh"), null);
  });
});

/** 真让 sh 读这一条（多行的也是），看 ssh 会收到哪几个参数 */
function posixArgs(command: string): string[] {
  ok(command.startsWith("ssh "), command);
  const run = spawnSync("sh", ["-c", `set -- ${command.slice(4)}; printf '%s\\0' "$@"`], { encoding: "utf8", env: childEnv() });
  strictEqual(run.status, 0, run.stderr);
  return run.stdout.split("\0").slice(0, -1);
}

describe("折成几行的命令：sh 拼回来的参数一字不差", { skip: process.platform === "win32" ? "要 sh" : false }, () => {
  it("关密码、配中转站、建团队账号、放最长的公钥、带引号与中文的段落", () => {
    const off = passwordOffRemote(zh.cloud.passwordOff);
    const folded = sshSessionCommand(SSH, "posix", off);
    ok(folded !== null && folded.includes("\n"));
    strictEqual(posixArgs(folded).at(-1), off);
    const key = passwordKeyCommand(SSH, KEY, "posix");
    ok(key !== null && key.includes("\n"));
    ok(posixArgs(key).at(-1)?.includes(KEY.split(" ").slice(0, 2).join(" ")));
    const quoted = `printf '%s\\n' '${"它说「好」".repeat(60)}' "it's" ${"'".repeat(300)}`;
    const mixed = sshSessionCommand(SSH, "posix", quoted);
    ok(mixed !== null && fitsTerminalLines(mixed), String(mixed === null ? "null" : longestLineBytes(mixed)));
    strictEqual(posixArgs(mixed).at(-1), quoted);
  });

  it("一行放得下的还是原来那一行，一个字不变", () => {
    strictEqual(sshSessionCommand("dev@192.0.2.10", "posix", "true"), "ssh -t -- dev@192.0.2.10 true");
    strictEqual(sshSessionCommand("dev@192.0.2.10", "powershell", "echo hi"), "ssh -t -- dev@192.0.2.10 'echo hi'");
  });
});
