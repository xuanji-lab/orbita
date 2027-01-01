import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { childEnv, noPosixShell } from "../../../../shared/test-env.test-util.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { fitsTerminalLines, inputBytesOf, longestLineBytes, TERMINAL_LINE_MAX, withStagedArguments } from "../terminal/terminal-input.ts";
import { posixArgs as modelPosixArgs } from "./native-argv.test-util.ts";
import { passwordOffRemote } from "./relay-prepare.ts";
import { everyCommand, KEY, OWN_KEY, SHELLS, SSH } from "./terminal-builders.test-util.ts";
import { passwordKeyCommand, setTerminalOwnKey, sshSessionCommand } from "./terminal-command.ts";

const LANGS = [
  ["en", en],
  ["zh", zh],
] as const;

describe("给人复制、画按钮时的整条：每一行都在 TERMINAL_LINE_MAX 之内", () => {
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
});

/** macOS 上数据目录底下、带空格的那种路径（放不进一行的参数写在这里） */
const STAGED_DIR = "/Users/someone-with-a-long-name/Library/Application Support/Orbita Dev/terminal-staged";
const STAGED = `${STAGED_DIR}/0123456789abcdef0123456789abcdef`;
const STAGED_LINE = /^sh -c 'a=\$\(cat -- "\$1"\) \|\| exit; rm -f -- "\$1"; shift; exec "\$@" "\$a"' sh '([^']+)' (ssh .*)$/;

describe("交给 POSIX 终端的每一条：整条就是一行、至多 TERMINAL_LINE_MAX 字节；放不进的参数在文件里，拼回来一字不差", () => {
  for (const ownKey of [null, OWN_KEY]) {
    for (const [lang, m] of LANGS) {
      it(`${lang}${ownKey === null ? "" : " · 自己一把钥匙"}：最长的账号、地址、公钥、路径、11 KB 以上的脚本`, () => {
        setTerminalOwnKey(ownKey);
        try {
          const copies = everyCommand("posix", m);
          let staged = 0;
          const files = new Map<string, string>();
          const delivered = withStagedArguments(
            (text) => {
              const path = `${STAGED_DIR}/${String(files.size).padStart(32, "0")}`;
              files.set(path, text);
              return path;
            },
            () => everyCommand("posix", m),
          );
          delivered.forEach((built, index) => {
            if (!built.ssh) return;
            const copy = copies[index]?.text ?? null;
            ok(built.text !== null && copy !== null, `${built.site} 没出命令`);
            ok(!/[\r\n]/.test(built.text), `${built.site}：不止一行`);
            ok(Buffer.byteLength(built.text) <= TERMINAL_LINE_MAX, `${built.site}：${String(Buffer.byteLength(built.text))} 字节`);
            const want = modelPosixArgs(copy);
            const found = STAGED_LINE.exec(built.text);
            if (found !== null) {
              staged += 1;
              deepStrictEqual([...modelPosixArgs(found[2] ?? ""), files.get(found[1] ?? "")], want, built.site);
            } else deepStrictEqual(modelPosixArgs(built.text), want, built.site);
          });
          ok(staged >= 3);
        } finally {
          setTerminalOwnKey(null);
        }
      });
    }
  }

  it("路径不合 portableArg、或拼出来还是放不进一行：不出命令", () => {
    for (const path of ['/data/a"b/f', "/data/f\\", `/${"p".repeat(TERMINAL_LINE_MAX)}`]) {
      const text = withStagedArguments(() => path, () => sshSessionCommand(SSH, "posix", "x".repeat(TERMINAL_LINE_MAX)));
      strictEqual(text, null, path.slice(0, 20));
    }
    strictEqual(withStagedArguments(() => null, () => sshSessionCommand(SSH, "posix", "x".repeat(TERMINAL_LINE_MAX))), null);
  });

  it("PowerShell 与 cmd 不经文件：交给终端时与复制时一样", () => {
    for (const shell of ["powershell", "cmd"] as const) {
      const long = sshSessionCommand(SSH, shell, "y".repeat(TERMINAL_LINE_MAX * 2));
      strictEqual(withStagedArguments(() => STAGED, () => sshSessionCommand(SSH, shell, "y".repeat(TERMINAL_LINE_MAX * 2))), long);
    }
  });
});

describe("交到终端那一刻", () => {
  it("交到终端那一刻：哪一行超了就整条不贴、不回车；空的也不贴（以后新加的命令绕过了拼法，也到不了半截）", () => {
    strictEqual(inputBytesOf({ text: `ssh host '${"x".repeat(TERMINAL_LINE_MAX)}'`, run: true }, "zsh", "linux"), null);
    strictEqual(inputBytesOf({ text: `ok\n${"x".repeat(TERMINAL_LINE_MAX + 1)}`, run: true }, "zsh", "linux"), null);
    strictEqual(inputBytesOf({ text: "", run: true }, "zsh", "linux"), null);
    strictEqual(inputBytesOf({ text: () => "", run: true }, "pwsh", "win32"), null);
    const long = `${"x".repeat(TERMINAL_LINE_MAX)}\n`.repeat(20);
    strictEqual(inputBytesOf({ text: long, run: true }, "zsh", "linux"), null);
    strictEqual(inputBytesOf({ text: long, run: true }, "pwsh", "win32")?.paste, long);
    strictEqual(inputBytesOf({ text: "汉".repeat(Math.floor(TERMINAL_LINE_MAX / 3) + 1) }, "zsh", "linux"), null);
  });
});

/** 真让 sh 读这一条（多行的也是），看 ssh 会收到哪几个参数 */
function posixArgs(command: string): string[] {
  ok(command.startsWith("ssh "), command);
  const run = spawnSync("sh", ["-c", `set -- ${command.slice(4)}; printf '%s\\0' "$@"`], { encoding: "utf8", env: childEnv() });
  strictEqual(run.status, 0, run.stderr);
  return run.stdout.split("\0").slice(0, -1);
}

describe("给人复制的整条折成几行：sh 拼回来的参数一字不差", { skip: noPosixShell() }, () => {
  it("关密码、配中转站、建团队账号、放最长的公钥、带引号与中文的段落", () => {
    const off = passwordOffRemote(zh.cloud.passwordOff);
    const folded = sshSessionCommand(SSH, "posix", off);
    ok(folded !== null && folded.includes("\n"));
    strictEqual(posixArgs(folded).at(-1), off);
    const key = passwordKeyCommand(SSH, KEY, "posix");
    ok(key !== null && key.includes("\n"));
    ok(posixArgs(key).at(-1)?.includes(KEY.split(" ").slice(0, 2).join(" ")));
    const quoted = `printf '%s\\n' '${"它说「好」".repeat(60)}' 'it'\\''s' ${"'".repeat(300)}`;
    const mixed = sshSessionCommand(SSH, "posix", quoted);
    ok(mixed !== null && fitsTerminalLines(mixed), String(mixed === null ? "null" : longestLineBytes(mixed)));
    strictEqual(posixArgs(mixed).at(-1), quoted);
  });

  it("一行放得下的还是原来那一行，一个字不变；PowerShell 里的 -- 引起来", () => {
    strictEqual(sshSessionCommand("dev@192.0.2.10", "posix", "true"), "ssh -t -- dev@192.0.2.10 true");
    strictEqual(sshSessionCommand("dev@192.0.2.10", "powershell", "echo hi"), "ssh -t '--' dev@192.0.2.10 'echo hi'");
  });
});
