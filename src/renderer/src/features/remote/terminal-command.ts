import { parsePublicKey, parseSshAddress, sshLogin } from "../../../../shared/remote-setup.ts";
import { sshIdentityArgs } from "../../../../shared/remote-ssh-identity.ts";
import { fitsTerminalLines, stagedPathOf, type ShellKind } from "../terminal/terminal-input.ts";
import { authorizeKeyCommand } from "./setup-guide.ts";

export { shellKindOf, type ShellKind } from "../terminal/terminal-input.ts";

const POSIX_BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;
/** 逗号在 PowerShell 里拼成数组；-- 是「参数到此为止」，交不交给外部程序各版本不一：这两样都引起来 */
const POWERSHELL_BARE = /^(?:-[A-Za-z]+|[A-Za-z0-9_+=:./][A-Za-z0-9_@+=:./-]*)$/;
const CMD_BARE = /^[A-Za-z0-9_@+=:,./-]+$/;

function posixQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell 把 ‘ ’ ‚ ‛ 也当单引号：哪一个都重一遍 */
function powershellQuoted(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
}

/** PowerShell 的单引号里只有重一遍这一种转义；cmd 的命令行上双引号、成对的 % 与换行都转义不了，只能不出命令 */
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
 * Windows 上 ssh.exe 的参数要经 PowerShell（5.1 与 7 的几种传参各不相同）或 cmd 拼成一行命令行、再由 C 运行库拆开：
 * 双引号、控制字符、末尾的反斜杠、空参数，几种拼法拆回来不一样。哪个参数带了这几样就不出命令
 */
function portableArg(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return value !== "" && !/["\u0000-\u001f\u007f]/.test(value) && !value.endsWith("\\");
}

/**
 * 放不进一行时、交给 POSIX 终端的那一行：最后一个参数在 $1 那个文件里，sh 读出来、删掉文件，再带着它 exec 原来那条命令。
 * 由 sh 来读，本机的交互 shell 只要认单引号（fish、tcsh 也行）
 */
const STAGED_RUN = 'a=$(cat -- "$1") || exit; rm -f -- "$1"; shift; exec "$@" "$a"';

/**
 * 一行放得下就是一行。放不下时：
 * - 正在交给 POSIX 终端：最后一个参数（总是交给那边跑的那一段）写进文件，这一行是 sh -c STAGED_RUN 文件 原来的命令；
 * - 其余（PowerShell；POSIX 上画按钮、给人复制）：把最后一个参数切成几段、各自引起来，一段一行：
 *   POSIX 用行尾的 \ 接行，相邻的引号段拼成同一个参数；PowerShell 用括号里的 + 接行。ssh 收到的参数一字不差。
 * cmd 没有能接行的写法，放不下就不出命令。哪一行超过 TERMINAL_LINE_MAX、哪个参数或路径不是 portableArg、文件写不成，都不出命令
 */
function commandOf(args: readonly string[], shell: ShellKind): string | null {
  if (!args.every(portableArg)) return null;
  const quoted = args.map((arg) => quoteArg(arg, shell));
  if (!quoted.every((arg): arg is string => arg !== null)) return null;
  const line = quoted.join(" ");
  if (fitsTerminalLines(line)) return line;
  if (shell === "cmd") return null;
  const staging = shell === "posix" ? stagedPathOf() : null;
  if (staging !== null) {
    const path = staging(args[args.length - 1] ?? "");
    if (path === null || !portableArg(path)) return null;
    const staged = ["sh", "-c", posixQuoted(STAGED_RUN), "sh", quoteArg(path, "posix"), ...quoted.slice(0, -1)].join(" ");
    return fitsTerminalLines(staged) ? staged : null;
  }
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
