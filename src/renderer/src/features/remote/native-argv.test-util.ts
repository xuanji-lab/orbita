/**
 * 模型：一行（或几行）贴进终端的 ssh 命令，ssh.exe / ssh 最后拿到哪几个参数。Linux 上跑不了 PowerShell，
 * 这里把它们的做法写成规则，交给 Windows 的审查对着真的 5.1 与 7 核对。只认 Orbita 拼得出的那几种写法，
 * 别的一律抛 OutsideModel：模型说不准的，不算过。
 *
 * PowerShell 读这一行（三个版本相同）：
 *   P1 不带引号的词只认 [A-Za-z0-9_+=:./@-]，不以 @ 开头；带逗号是数组（交出去成了几个参数），不认。
 *   P2 以 - 开头的词只认 -字母；正好是 -- 的是「参数到此为止」的记号，交不交给外部程序各版本说法不一，不认。
 *   P3 单引号串里四个字符都算单引号：' ‘ ’ ‚ ‛。两个连着是一个字面的（取后一个），落单的一个就是串的结尾。
 *   P4 括号里用 + 连起来的几个单引号串（+ 在行尾时可以换行）是一个参数（放不下一行时的折行写法）。
 * PowerShell 把参数交给外部程序（拼成一行命令行）：
 *   L1（5.1 与 7 的 Legacy）：空串不交；有空白、且空白不在成对的双引号里（前面带 \ 的双引号不算数）的，整个包上 "…"，
 *       里面的双引号原样；别的原样。
 *   L2（只 7 的 Legacy）：包上 "…" 时，末尾的一串 \ 再重一遍；5.1 不重。
 *   S1（7.3 起的 Standard；Windows 模式下 ssh.exe 也走它）：空串交 ""；有空白或双引号的包上 "…"，
 *       里面的 " 写成 \"，紧挨在 " 前与末尾的 \ 重一遍；别的原样。
 *   W1 Windows 模式只对 cmd、.bat/.cmd、cscript / wscript、.js/.vbs/.wsf、msiexec 等几个回到 Legacy，ssh 不在其中。
 * cmd 读这一行：
 *   K1 只有一行；引号外不能有 & | < > ^ ( ) !；% 至多一个（一个照原样）；"…" 里不能再有 "。之后整行原样交给 ssh.exe。
 * C 运行库（UCRT）把命令行拆成 argv：
 *   C1 引号外的空格、制表符分开参数；" 进出引号；引号里连着的 "" 是一个字面的 "，仍在引号里。
 *   C2 2n 个 \ 后跟 " → n 个 \，" 照 C1；2n+1 个 \ 后跟 " → n 个 \ 加一个字面的 "；后面不是 " 的 \ 原样。
 * POSIX sh 读这一行（拿来当参照，另有测试对着真的 sh 核对）：
 *   X1 空格分开；单引号里一切原样；引号外 \ 后跟换行是接行，\ 后跟别的是那个字；相邻的几段拼成一个词。
 */
export class OutsideModel extends Error {}

export type PowerShellMode = "5.1" | "7-legacy" | "7-standard" | "7-windows";

export const POWERSHELL_MODES: readonly PowerShellMode[] = ["5.1", "7-legacy", "7-standard", "7-windows"];

const SINGLE_QUOTES = new Set(["'", "‘", "’", "‚", "‛"]);
const BARE = /^[A-Za-z0-9_+=:./@-]+$/;

interface Cursor {
  text: string;
  at: number;
}

function singleQuoted(cursor: Cursor): string {
  let value = "";
  cursor.at += 1;
  for (;;) {
    const char = cursor.text[cursor.at];
    if (char === undefined) throw new OutsideModel("单引号没合上");
    if (SINGLE_QUOTES.has(char)) {
      const next = cursor.text[cursor.at + 1];
      if (next !== undefined && SINGLE_QUOTES.has(next)) {
        value += next;
        cursor.at += 2;
        continue;
      }
      cursor.at += 1;
      return value;
    }
    value += char;
    cursor.at += 1;
  }
}

function parenthesized(cursor: Cursor): string {
  let value = "";
  cursor.at += 1;
  for (;;) {
    if (!SINGLE_QUOTES.has(cursor.text[cursor.at] ?? "")) throw new OutsideModel("括号里不是单引号串");
    value += singleQuoted(cursor);
    if (cursor.text[cursor.at] === ")") {
      cursor.at += 1;
      return value;
    }
    const joint = /^ \+\n? ?/.exec(cursor.text.slice(cursor.at));
    if (joint === null) throw new OutsideModel("括号里两个串之间不是 +");
    cursor.at += joint[0].length;
  }
}

function powershellTokens(line: string): string[] {
  const cursor: Cursor = { text: line, at: 0 };
  const tokens: string[] = [];
  while (cursor.at < line.length) {
    const char = line[cursor.at] ?? "";
    if (char === " ") {
      cursor.at += 1;
      continue;
    }
    if (char === "\n") throw new OutsideModel("括号外的换行");
    if (SINGLE_QUOTES.has(char)) {
      tokens.push(singleQuoted(cursor));
    } else if (char === "(") {
      tokens.push(parenthesized(cursor));
    } else {
      let end = cursor.at;
      while (end < line.length && line[end] !== " " && line[end] !== "\n") end += 1;
      const word = line.slice(cursor.at, end);
      cursor.at = end;
      if (word === "--") throw new OutsideModel("不带引号的 --");
      else if (word.startsWith("-") && !/^-[A-Za-z]+$/.test(word)) throw new OutsideModel(`以 - 开头的词：${word}`);
      else if (!BARE.test(word) || word.startsWith("@")) throw new OutsideModel(`不带引号的词：${word.slice(0, 40)}`);
      else tokens.push(word);
      continue;
    }
    const after = line[cursor.at];
    if (after !== undefined && after !== " ") throw new OutsideModel("引号串后面紧跟着别的字");
  }
  return tokens;
}

/** PowerShell 读完这一行（括号里可以换行），交给 ssh 的参数（还没拼成命令行） */
export function powershellArgs(typed: string): string[] {
  const tokens = powershellTokens(typed);
  if (tokens[0] !== "ssh") throw new OutsideModel(`不是 ssh 那一行：${typed.slice(0, 40)}`);
  return tokens.slice(1);
}

function legacyNeedsQuotes(arg: string): boolean {
  let quotes = 0;
  let backslash = false;
  for (const char of arg) {
    if (char === '"' && !backslash) quotes += 1;
    else if (/\s/.test(char) && quotes % 2 === 0) return true;
    backslash = char === "\\";
  }
  return false;
}

function legacyArg(arg: string, doubleTrailing: boolean): string | null {
  if (arg === "") return null;
  if (!legacyNeedsQuotes(arg)) return arg;
  const trailing = doubleTrailing ? (/\\+$/.exec(arg)?.[0] ?? "") : "";
  return `"${arg}${trailing}"`;
}

function standardArg(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === '"') out += "\\".repeat(backslashes * 2 + 1) + '"';
    else out += "\\".repeat(backslashes) + char;
    backslashes = 0;
  }
  return `${out}${"\\".repeat(backslashes * 2)}"`;
}

const WINDOWS_MODE_LEGACY = /^(cmd|cscript|wscript|msiexec|find)(\.exe)?$|\.(bat|cmd|js|vbs|wsf)$/i;

/** PowerShell 拼给外部程序的那一行命令行（程序名之后） */
export function powershellCommandLine(args: readonly string[], mode: PowerShellMode, program = "ssh"): string {
  const legacy = mode === "5.1" || mode === "7-legacy" || (mode === "7-windows" && WINDOWS_MODE_LEGACY.test(program));
  const parts = args.map((arg) => (legacy ? legacyArg(arg, mode !== "5.1") : standardArg(arg)));
  return parts.filter((part): part is string => part !== null).join(" ");
}

/** cmd 读这一行：交给 ssh.exe 的命令行（程序名之后） */
export function cmdCommandLine(typed: string): string {
  if (typed.includes("\n")) throw new OutsideModel("cmd 不止一行");
  if (!typed.startsWith("ssh ")) throw new OutsideModel("不是 ssh 那一行");
  const rest = typed.slice(4);
  if ((rest.match(/%/g) ?? []).length > 1) throw new OutsideModel("两个以上的 %");
  let quoted = false;
  for (const char of rest) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && /[&|<>^()!]/.test(char)) throw new OutsideModel(`引号外的 ${char}`);
  }
  if (quoted) throw new OutsideModel("双引号没合上");
  return rest;
}

/** UCRT 拆命令行（程序名之后的那一段） */
export function crtArgv(commandLine: string): string[] {
  const args: string[] = [];
  let at = 0;
  const text = commandLine;
  while (at < text.length) {
    while (text[at] === " " || text[at] === "\t") at += 1;
    if (at >= text.length) break;
    let arg = "";
    let quoted = false;
    for (;;) {
      const char = text[at];
      if (char === undefined) break;
      if (!quoted && (char === " " || char === "\t")) break;
      if (char === "\\") {
        let run = 0;
        while (text[at] === "\\") {
          run += 1;
          at += 1;
        }
        if (text[at] === '"') {
          arg += "\\".repeat(Math.floor(run / 2));
          if (run % 2 === 1) {
            arg += '"';
            at += 1;
          }
        } else arg += "\\".repeat(run);
        continue;
      }
      if (char === '"') {
        if (quoted && text[at + 1] === '"') {
          arg += '"';
          at += 2;
          continue;
        }
        quoted = !quoted;
        at += 1;
        continue;
      }
      arg += char;
      at += 1;
    }
    args.push(arg);
  }
  return args;
}

/** POSIX sh 读这一行（或用 \ 接起来的几行）：ssh 之后的参数 */
export function posixArgs(typed: string): string[] {
  if (!typed.startsWith("ssh ")) throw new OutsideModel("不是 ssh 那一行");
  const text = typed.slice(4);
  const args: string[] = [];
  let word: string | null = null;
  let at = 0;
  while (at < text.length) {
    const char = text[at] ?? "";
    if (char === " ") {
      if (word !== null) args.push(word);
      word = null;
      at += 1;
    } else if (char === "'") {
      const end = text.indexOf("'", at + 1);
      if (end < 0) throw new OutsideModel("单引号没合上");
      word = (word ?? "") + text.slice(at + 1, end);
      at = end + 1;
    } else if (char === "\\") {
      const next = text[at + 1];
      if (next === undefined) throw new OutsideModel("行尾落单的 \\");
      if (next !== "\n") word = (word ?? "") + next;
      at += 2;
    } else if (char === "\n") {
      throw new OutsideModel("没接上的换行");
    } else if (/[A-Za-z0-9_@%+=:,./-]/.test(char)) {
      word = (word ?? "") + char;
      at += 1;
    } else throw new OutsideModel(`引号外的 ${char}`);
  }
  if (word !== null) args.push(word);
  return args;
}

export type TypedShell = "posix" | "cmd" | PowerShellMode;

/** 按 shell 读这一行，ssh 拿到的参数 */
export function argvThrough(typed: string, shell: TypedShell): string[] {
  if (shell === "posix") return posixArgs(typed);
  if (shell === "cmd") return crtArgv(cmdCommandLine(typed));
  return crtArgv(powershellCommandLine(powershellArgs(typed), shell));
}
