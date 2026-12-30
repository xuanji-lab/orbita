/**
 * 每一处交给终端、或给人复制去终端里贴的命令，长到它们能长的样子。terminal-lines 与 terminal-native-argv 两个测试走同一份。
 */
import { ok } from "node:assert/strict";
import type { en } from "../../messages-en.ts";
import { agentTerminalRemote } from "./agent-choices.ts";
import { agentInstallRemote, agentSignInRemote, type PresetAgent } from "./linked-agent.ts";
import { passwordOffTerminal, type RelayNeed } from "./relay-setup.ts";
import { passwordOffRemote, relayPrepareCommand, relayPrepareScript } from "./relay-prepare.ts";
import { relayTunnelRemote } from "./relay-steps.ts";
import { loopbackAuthCommand, relayKeyCommand, relayTunnelCommand, relayTunnelFull, tailscalePingCommand } from "./route-guide.ts";
import { retentionCommand } from "./setup-guide.ts";
import { teamAccountCommand, teamAccountScript } from "./team-account.ts";
import { claudeLoginRemote, passwordKeyCommand, sshSessionCommand, type ShellKind } from "./terminal-command.ts";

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

export const KEY = longestKey();
/** parseSshAddress 收得下的最长地址（255 个字） */
export const SSH = `${"u".repeat(32)}@${"h".repeat(255 - 33 - 6)}:65535`;
const ACCOUNT = "a".repeat(32);
const HOST = "h".repeat(200);
export const LONG_PATH = `/${"p".repeat(1023)}`;
export const SHELLS: readonly ShellKind[] = ["posix", "powershell", "cmd"];
const AGENTS: readonly PresetAgent[] = ["claude-code", "codex", "kimi", "antigravity"];
/** 开发版自己一把钥匙时 ssh 前面多出 -i 那一段：macOS 上 Application Support 底下的路径 */
export const OWN_KEY = "/Users/someone-with-a-long-name/Library/Application Support/Orbita Dev/remote/own-ssh-key/id_ed25519";

export interface Built {
  site: string;
  text: string | null;
  /** 这一条不该因为太长而没有：posix、PowerShell 都得有 */
  needed: boolean;
  /** 交给终端、经 ssh 跑的（不是只给人复制的那几段） */
  ssh: boolean;
}

/** 那边报回来的路径（Claude Code 在哪、登录目录、家目录）：默认最长的；也可以换成带引号、反斜杠的 */
export interface RemotePaths {
  path: string;
  configDir: string;
  home: string;
}

const LONGEST: RemotePaths = { path: LONG_PATH, configDir: LONG_PATH, home: "/home/u" };

export function everyCommand(shell: ShellKind, m: typeof en, paths: RemotePaths = LONGEST): Built[] {
  const typed = (site: string, text: string | null): Built => ({ site, text, needed: shell !== "cmd", ssh: true });
  const copied = (site: string, text: string | null): Built => ({ site, text, needed: true, ssh: false });
  const prepare = relayPrepareScript({ account: ACCOUNT, port: 65535, sshPort: 22, publicKey: KEY }, m.cloud.relayPrepare);
  const team = teamAccountScript({ teamId: "tm-0123456789abcdef", publicKey: KEY }, m.cloud.teamAccount.script);
  ok(prepare !== null && team !== null);
  const target = { relay: { host: HOST, port: 65535, account: ACCOUNT }, relaySshPort: 65535, sshdPort: 65535 };
  const hint = m.cloud.agentsTab.switchHint["claude-code"] ?? null;
  const { path, configDir, home } = paths;
  const off: Extract<RelayNeed, { kind: "password-off" }> = { kind: "password-off", command: passwordOffRemote(m.cloud.passwordOff), login: SSH };
  return [
    typed("JoinCloudComputer AdmitStep：passwordKeyCommand", passwordKeyCommand(SSH, KEY, shell)),
    typed("JoinCloudComputer / AgentsPanel：sshSessionCommand", sshSessionCommand(SSH, shell)),
    typed("JoinCloudComputer / CloudSettings：claudeLoginRemote", sshSessionCommand(SSH, shell, claudeLoginRemote(path, configDir, home))),
    ...AGENTS.map((agent) => typed(`AgentPicker：${agent}`, sshSessionCommand(SSH, shell, agentTerminalRemote(agent, configDir, home) ?? null))),
    ...AGENTS.map((agent) => typed(`AgentsPanel 更新：${agent}`, sshSessionCommand(SSH, shell, agentInstallRemote(agent, configDir, home)))),
    ...AGENTS.map((agent) => typed(`AgentsPanel 登录：${agent}`, sshSessionCommand(SSH, shell, agentSignInRemote(agent, path, configDir, home, hint)))),
    typed("RelaySteps 关密码：passwordOffTerminal", passwordOffTerminal(off, shell)),
    typed("RelaySteps 查密码：loopbackAuthCommand", sshSessionCommand(SSH, shell, loopbackAuthCommand(65535))),
    typed("RelaySteps 生成钥匙：relayKeyCommand", sshSessionCommand(SSH, shell, relayKeyCommand())),
    typed("RelaySteps 手跑转发：relayTunnelRemote", sshSessionCommand(SSH, shell, relayTunnelRemote(target, true))),
    typed("RelaySteps 手跑转发（不常驻）：relayTunnelRemote", sshSessionCommand(SSH, shell, relayTunnelRemote(target, false))),
    typed("RelaySteps 配中转站：relayPrepareCommand", relayPrepareCommand({ account: ACCOUNT, host: HOST }, 65535, prepare, shell)),
    typed("TeamAccountStep：teamAccountCommand", teamAccountCommand({ user: "u".repeat(32), host: HOST, port: 65535 }, team, shell)),
    copied("RelaySteps 复制：relayTunnelFull", relayTunnelFull(target.relay, 65535, 65535, "linux")),
    copied("RelaySteps 复制（不是 Linux、装不了常驻）：relayTunnelFull", relayTunnelFull(target.relay, 65535, 65535, "macos")),
    copied("RelaySteps 复制：relayTunnelCommand", relayTunnelCommand(target.relay, 65535, 65535)),
    copied("RelaySteps 复制：relayKeyCommand", relayKeyCommand()),
    copied("RetentionDetail 复制（默认目录）：retentionCommand", retentionCommand("default")),
    copied("RetentionDetail 复制：retentionCommand", retentionCommand({ dir: `/${"d".repeat(255)}`, home: "/home/u" })),
    copied("RouteGuide 复制：tailscalePingCommand", tailscalePingCommand(`u@${"h".repeat(200)}`)),
  ];
}

