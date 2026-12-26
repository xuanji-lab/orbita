import { parsePublicKey, parseSshAddress, sshLogin } from "../../../../shared/remote-setup.ts";
import { sshIdentityArgs } from "../../../../shared/remote-ssh-identity.ts";
import { authorizeKeyCommand } from "./setup-guide.ts";

export type ShellKind = "posix" | "powershell" | "cmd";

export function shellKindOf(shell: string, platform: string): ShellKind {
  const name = shell.trim().toLowerCase().replace(/\.exe$/, "");
  if (name === "pwsh" || name === "powershell") return "powershell";
  if (name === "cmd") return "cmd";
  if (name === "") return platform === "win32" ? "powershell" : "posix";
  return "posix";
}

const POSIX_BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const POWERSHELL_BARE = /^[A-Za-z0-9_+=:,./-][A-Za-z0-9_@+=:,./-]*$/;
const CMD_BARE = /^[A-Za-z0-9_@+=:,./-]+$/;

/** PowerShell 的单引号里只有 '' 一种转义；cmd 的命令行上双引号和成对的 % 转义不了，只能不出命令 */
export function quoteArg(value: string, shell: ShellKind): string | null {
  if (shell === "posix") return POSIX_BARE.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
  if (shell === "powershell") return POWERSHELL_BARE.test(value) ? value : `'${value.replace(/'/g, "''")}'`;
  if (value.includes('"') || (value.match(/%/g) ?? []).length > 1) return null;
  return CMD_BARE.test(value) ? value : `"${value}"`;
}

function commandOf(args: readonly string[], shell: ShellKind): string | null {
  const quoted = args.map((arg) => quoteArg(arg, shell));
  return quoted.every((arg): arg is string => arg !== null) ? quoted.join(" ") : null;
}

let ownKey: string | null = null;

/** main.tsx 启动时设一次：开发版自己一把钥匙时，交给终端的 ssh 也只用它 */
export function setTerminalOwnKey(path: string | null): void {
  ownKey = path;
}

/** 目标放在 `--` 之后：以 - 开头的地址也不会被 ssh 当成选项 */
function targetArgs(ssh: string): string[] | null {
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return null;
  const { port } = parsed.address;
  return [...sshIdentityArgs(ownKey), ...(port === null ? [] : ["-p", String(port)]), "--", sshLogin(parsed.address)];
}

export function passwordKeyCommand(ssh: string, publicKey: string, shell: ShellKind): string | null {
  const target = targetArgs(ssh);
  const key = parsePublicKey(publicKey);
  if (target === null || !key.ok) return null;
  return commandOf(["ssh", ...target, authorizeKeyCommand(key)], shell);
}

export function sshSessionCommand(ssh: string, shell: ShellKind, remote: string | null = null): string | null {
  const target = targetArgs(ssh);
  if (target === null) return null;
  return commandOf(["ssh", "-t", ...target, ...(remote === null ? [] : [remote])], shell);
}

function posixWord(value: string): string {
  return POSIX_BARE.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 登录目录不是默认的那个时，不带 CLAUDE_CONFIG_DIR 登进去的会是另一份 */
export function claudeLoginRemote(claudePath: string, configDir: string | null, home: string | null): string {
  const standard = home !== null && configDir === `${home.replace(/\/+$/, "")}/.claude`;
  return configDir === null || standard ? posixWord(claudePath) : `CLAUDE_CONFIG_DIR=${posixWord(configDir)} ${posixWord(claudePath)}`;
}
