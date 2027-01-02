import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it, mock } from "node:test";
import { TERMINAL_STAGE_LIMIT } from "../../shared/terminal.ts";

/** 给定了就用它当文件名的来源，否则用真的 */
let forcedName: Buffer | null = null;
mock.module("node:crypto", {
  namedExports: { randomBytes: (size: number) => forcedName ?? randomBytes(size) },
});

const { stageTerminalText, sweepStagedTerminalText } = await import("./staged-input.ts");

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

  it("目录早就在、权限更宽（0755）：先收成 0700 再写", { skip: POSIX ? false : "要 POSIX 权限位" }, async () => {
    const dir = join(root(), "terminal-staged");
    mkdirSync(dir, { mode: 0o755 });
    ok((await stageTerminalText(dir, "x")) !== null);
    strictEqual(statSync(dir).mode & 0o777, 0o700);
  });

  it("那个名字上已经有东西（指向别处的链接）：不写、不顺着链接写过去，回 null", { skip: POSIX ? false : "要建符号链接" }, async () => {
    const base = root();
    const dir = join(base, "terminal-staged");
    mkdirSync(dir, { mode: 0o700 });
    const outside = join(base, "outside");
    writeFileSync(outside, "keep");
    forcedName = Buffer.alloc(16, 0xab);
    try {
      symlinkSync(outside, join(dir, "ab".repeat(16)));
      strictEqual(await stageTerminalText(dir, "x"), null);
    } finally {
      forcedName = null;
    }
    strictEqual(readFileSync(outside, "utf8"), "keep");
    deepStrictEqual(readdirSync(dir), ["ab".repeat(16)]);
  });

  it("文件建好了、写到一半失败：回 null，不留文件", async () => {
    const dir = join(root(), "terminal-staged");
    const probe = await open(join(dirname(dir), "probe"), "w");
    const proto = Object.getPrototypeOf(probe) as { writeFile: (...args: unknown[]) => Promise<void> };
    await probe.close();
    const failing = mock.method(proto, "writeFile", async function (this: { close: () => Promise<void> }) {
      await this.close();
      throw new Error("no space left on device");
    });
    try {
      strictEqual(await stageTerminalText(dir, "x"), null);
      strictEqual(failing.mock.callCount(), 1);
    } finally {
      failing.mock.restore();
    }
    deepStrictEqual(readdirSync(dir), []);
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
