import { ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { childEnv, noPosixShell } from "../../../../shared/test-env.test-util.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { fitsTerminalLines, inputBytesOf, longestLineBytes, TERMINAL_LINE_MAX } from "../terminal/terminal-input.ts";
import { passwordOffRemote } from "./relay-prepare.ts";
import { everyCommand, KEY, OWN_KEY, SHELLS, SSH } from "./terminal-builders.test-util.ts";
import { passwordKeyCommand, setTerminalOwnKey, sshSessionCommand } from "./terminal-command.ts";
import { WRITE_BLOCK_BYTES, WRITE_FALLBACK_MS, WriteQueue } from "../../../../terminal/write-queue.ts";

const LANGS = [
  ["en", en],
  ["zh", zh],
] as const;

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

  it("经 runtime 的写队列交给 pty：每一条（xterm 贴的样子，换行成 \\r，后面跟回车）一块至多 512 字节，拼回来一字不差", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const ownKey of [null, OWN_KEY]) {
      setTerminalOwnKey(ownKey);
      try {
        for (const [, m] of LANGS) {
          for (const shell of SHELLS) {
            for (const built of everyCommand(shell, m)) {
              if (built.text === null) continue;
              const writes: string[] = [];
              const queue = new WriteQueue((data) => writes.push(data));
              const pasted = built.text.replace(/\n/g, "\r");
              queue.input(pasted);
              queue.input("\r");
              for (let round = 0; round < 1000 && !queue.idle; round += 1) t.mock.timers.tick(WRITE_FALLBACK_MS);
              ok(queue.idle, built.site);
              strictEqual(writes.join(""), `${pasted}\r`, built.site);
              ok(writes.every((each) => Buffer.byteLength(each) <= WRITE_BLOCK_BYTES), built.site);
            }
          }
        }
      } finally {
        setTerminalOwnKey(null);
      }
    }
  });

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

describe("折成几行的命令：sh 拼回来的参数一字不差", { skip: noPosixShell() }, () => {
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
