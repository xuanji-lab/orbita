import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { TERMINAL_STAGE_LIMIT } from "../../shared/terminal.ts";
import { stageTerminalText, sweepStagedTerminalText } from "./staged-input.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const made = mkdtempSync(join(tmpdir(), "orbita-staged-"));
  roots.push(made);
  return made;
}

const POSIX = process.platform !== "win32";

describe("stageTerminalText：写进数据目录底下自己的文件", () => {
  it("目录 0700、文件 0600、名字随机、内容一字不差；再写一次是另一个文件", async () => {
    const dir = join(root(), "Application Support", "terminal-staged");
    const text = `bash -c '${"汉字 x".repeat(3000)}'`;
    const first = await stageTerminalText(dir, text);
    const second = await stageTerminalText(dir, text);
    ok(first !== null && second !== null);
    strictEqual(dirname(first), dir);
    ok(first !== second);
    ok(/^[0-9a-f]{32}$/.test(first.slice(dir.length + 1)));
    strictEqual(readFileSync(first, "utf8"), text);
    if (POSIX) {
      strictEqual(statSync(dir).mode & 0o777, 0o700);
      strictEqual(statSync(first).mode & 0o777, 0o600);
    }
  });

  it("目录那里是悬空的链接、指向别处的链接、一个文件：不写，回 null", { skip: POSIX ? false : "要建符号链接" }, async () => {
    const base = root();
    const dangling = join(base, "dangling");
    symlinkSync(join(base, "nowhere"), dangling);
    strictEqual(await stageTerminalText(dangling, "x"), null);
    ok(!existsSync(join(base, "nowhere")));
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    const linked = join(base, "linked");
    symlinkSync(elsewhere, linked);
    strictEqual(await stageTerminalText(linked, "x"), null);
    deepStrictEqual(readdirSync(elsewhere), []);
    const file = join(base, "file");
    writeFileSync(file, "");
    strictEqual(await stageTerminalText(file, "x"), null);
  });

  it("不是字符串、空的、超过上限：不写", async () => {
    const dir = join(root(), "terminal-staged");
    for (const text of [undefined, 42, "", "x".repeat(TERMINAL_STAGE_LIMIT + 1)]) strictEqual(await stageTerminalText(dir, text), null);
    ok(!existsSync(dir) || readdirSync(dir).length === 0);
    ok((await stageTerminalText(dir, "x".repeat(TERMINAL_STAGE_LIMIT))) !== null);
  });
});

describe("sweepStagedTerminalText：启动时清掉用剩下的", () => {
  it("只删这个目录里 Orbita 起的名字；目录不在也不出错", async () => {
    const dir = join(root(), "terminal-staged");
    await sweepStagedTerminalText(dir);
    const left = await stageTerminalText(dir, "left over");
    ok(left !== null);
    writeFileSync(join(dir, "notes.txt"), "keep");
    await sweepStagedTerminalText(dir);
    deepStrictEqual(readdirSync(dir), ["notes.txt"]);
  });
});
