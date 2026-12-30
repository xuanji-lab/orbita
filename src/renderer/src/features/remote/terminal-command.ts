import { parsePublicKey, parseSshAddress, sshLogin } from "../../../../shared/remote-setup.ts";
import { sshIdentityArgs } from "../../../../shared/remote-ssh-identity.ts";
import { fitsTerminalLines } from "../terminal/terminal-input.ts";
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

function posixQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function powershellQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** PowerShell 的单引号里只有 '' 一种转义；cmd 的命令行上双引号、成对的 % 与换行都转义不了，只能不出命令 */
export function quoteArg(value: string, shell: ShellKind): string | null {
  if (shell === "posix") return POSIX_BARE.test(value) ? value : posixQuoted(value);
  if (shell === "powershell") return POWERSHELL_BARE.test(value) ? value : powershellQuoted(value);
  if (value.includes('"') || /[\r\n]/.test(value) || (value.match(/%/g) ?? []).length > 1) return null;
  return CMD_BARE.test(value) ? value : `"${value}"`;
}

/** 折行时每一段引起来之后的字节数，远在 TERMINAL_LINE_MAX 之下：前面那一行（ssh 与目标）也放得下 */
const PIECE_BYTES = 160;

const encoder = new TextEncoder();

function piecesOf(value: string, quote: (piece: string) => string): string[] {
  const pieces: string[] = [];
  let piece = "";
  for (const char of value) {
    if (piece !== "" && encoder.encode(quote(piece + char)).length > PIECE_BYTES) {
      pieces.push(quote(piece));
      piece = "";
    }
    piece += char;
  }
  pieces.push(quote(piece));
  return pieces;
}

/**
 * 一行放得下就是一行。放不下时把最后一个参数（总是交给那边跑的那一段）切成几段、各自引起来，一段一行：
 * POSIX 用行尾的 \ 接行，相邻的引号段拼成同一个参数；PowerShell 用括号里的 + 接行。ssh 收到的参数一字不差。
 * cmd 没有能接行的写法，放不下就不出命令。哪一行超过 TERMINAL_LINE_MAX 都不出命令
 */
function commandOf(args: readonly string[], shell: ShellKind): string | null {
  const quoted = args.map((arg) => quoteArg(arg, shell));
  if (!quoted.every((arg): arg is string => arg !== null)) return null;
  const line = quoted.join(" ");
  if (fitsTerminalLines(line)) return line;
  if (shell === "cmd") return null;
  const head = quoted.slice(0, -1).join(" ");
  const last = args[args.length - 1] ?? "";
  const folded =
    shell === "posix" ? `${head} \\\n${piecesOf(last, posixQuoted).join("\\\n")}` : `${head} (${piecesOf(last, powershellQuoted).join(" +\n")})`;
  return fitsTerminalLines(folded) ? folded : null;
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
