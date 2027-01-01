import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type * as Fs from "node:fs";
import { constants as fsConstants } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorCode, ioErrorCode, isNotFound, isUnreadable, openRegularFile, readRegularFile, streamRegularFile } from "./fs-errors.ts";
import { scanJsonlLines } from "./jsonl-scan.ts";
import { missingTool } from "../shared/test-env.test-util.ts";
import { watchOpens, type WatchedOpens } from "./fifo.test-util.ts";

describe("isNotFound", () => {
  test("ENOENT 是「查无此物」——目录还没建，返回空是对的", () => {
    assert.equal(isNotFound(Object.assign(new Error("no such file"), { code: "ENOENT" })), true);
  });

  // 这条是这一刀的由来：权限坏了曾经被当成「一条都没有」
  test("EACCES 不是「没有」，是「读不出来」", () => {
    assert.equal(isNotFound(Object.assign(new Error("permission denied"), { code: "EACCES" })), false);
  });

  test("ENOTDIR 也不是「没有」——该是目录的地方成了文件，说明盘上的东西不对劲", () => {
    assert.equal(isNotFound(Object.assign(new Error("not a directory"), { code: "ENOTDIR" })), false);
  });

  test("不带 code 的普通错误不算「没有」", () => {
    assert.equal(isNotFound(new Error("boom")), false);
  });

  test("null / 字符串这类非对象不会把判定弄崩", () => {
    assert.equal(isNotFound(null), false);
    assert.equal(isNotFound("ENOENT"), false);
    assert.equal(errorCode(undefined), null);
  });

  test("code 不是字符串就当没有 code", () => {
    assert.equal(errorCode(Object.assign(new Error("x"), { code: 2 })), null);
  });
});

describe("isUnreadable / ioErrorCode：在却读不出来，不列白名单；程序错不算", () => {
  const io = (code: string): Error => Object.assign(new Error(`${code}: x`), { code, syscall: "read" });

  test("系统报的每一个非 ENOENT 的码都算读不出来（不只是常见的那几个）", () => {
    for (const code of ["EISDIR", "EACCES", "EPERM", "EIO", "EBUSY", "ELOOP", "ESTALE", "ENXIO", "EMFILE", "ENOTDIR", "EAGAIN"]) assert.equal(isUnreadable(io(code)), true, code);
  });

  test("ENOENT 是不在，不是读不出来；它仍是系统报的错", () => {
    assert.equal(isUnreadable(io("ENOENT")), false);
    assert.equal(ioErrorCode(io("ENOENT")), "ENOENT");
  });

  test("没有 code 的（TypeError）、Node 自己的 ERR_*、非对象：是程序错，不算", () => {
    assert.equal(isUnreadable(new TypeError("x is not a function")), false);
    assert.equal(isUnreadable(Object.assign(new RangeError("out of range"), { code: "ERR_OUT_OF_RANGE" })), false);
    assert.equal(ioErrorCode(Object.assign(new Error("x"), { code: "ERR_INVALID_ARG_TYPE" })), null);
    assert.equal(isUnreadable("EIO"), false);
    assert.equal(isUnreadable(null), false);
  });
});

/** 一个可能卡住的读要在 ms 里回来；卡住了就报错，并由调用方在收尾时放开它 */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still waiting after ${String(ms)} ms`)), ms);
  });
  try {
    return await Promise.race([work, bound]);
  } finally {
    clearTimeout(timer);
  }
}

const NO_FIFO = process.platform === "win32" ? "Windows 的盘上没有 FIFO" : missingTool("mkfifo");

describe("该是普通文件的位置上是 FIFO：打开不等，认出它不是普通文件", () => {
  let dir = "";
  afterEach(async () => {
    if (dir !== "") await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  for (const [how, read] of [
    ["openRegularFile", (path: string) => openRegularFile(path)],
    ["readRegularFile", (path: string) => readRegularFile(path)],
    ["streamRegularFile", (path: string) => streamRegularFile(path)],
    ["scanJsonlLines", (path: string) => scanJsonlLines(path, () => true, () => undefined)],
  ] as const) test(`${how}：真的 FIFO（mkfifo 建的，没有写的那一头）——两秒内抛「读不出来」，不占着文件线程`, { skip: NO_FIFO }, async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-fifo-"));
    const fifo = join(dir, "s.jsonl");
    execFileSync("mkfifo", [fifo]);
    try {
      const error = await within(2000, how, read(fifo).then(() => null, (cause: unknown) => cause));
      assert.ok(isUnreadable(error), `${how}: ${String(error)}`);
      assert.equal(errorCode(error), "EINVAL");
    } finally {
      // 卡住了的读要等到有人打开写的那一头；不等地打开一下放开它，测试进程才退得出来
      await open(fifo, fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0)).then((handle) => handle.close(), () => undefined);
    }
  });

  test("每一种读本地记录的方式打开时都带「不等」（注入的 open，各平台都跑；Windows 没有 O_NONBLOCK，那里就是只读）", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-fifo-"));
    const file = join(dir, "s.jsonl");
    await writeFile(file, '{"id":"a"}\n');
    const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof FsPromises;
    const realOpen = fsp.open;
    const flags: unknown[] = [];
    fsp.open = (async (...args: Parameters<typeof realOpen>) => {
      if (String(args[0]) === file) flags.push(args[1]);
      return realOpen(...args);
    }) as typeof realOpen;
    syncBuiltinESMExports();
    try {
      await (await openRegularFile(file)).handle.close();
      await readRegularFile(file);
      for await (const chunk of await streamRegularFile(file)) assert.ok(chunk !== undefined);
      await scanJsonlLines(file, () => true, () => undefined);
    } finally {
      fsp.open = realOpen;
      syncBuiltinESMExports();
    }
    const expected = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
    assert.deepEqual(flags, [expected, expected, expected, expected]);
    if (process.platform !== "win32") assert.ok((expected & fsConstants.O_NONBLOCK) !== 0, "POSIX 上带 O_NONBLOCK");
  });

  test("带「不等」打开的普通文件照常读：整份、按范围、逐行", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-fifo-"));
    const file = join(dir, "s.jsonl");
    const text = Array.from({ length: 2000 }, (_, index) => JSON.stringify({ id: `r${String(index)}`, pad: "x".repeat(200) })).join("\n") + "\n";
    await writeFile(file, text);
    assert.equal((await readRegularFile(file)).toString("utf8"), text);
    const parts: Buffer[] = [];
    for await (const chunk of await streamRegularFile(file, { start: 10, end: 99_999 })) parts.push(chunk as Buffer);
    assert.equal(Buffer.concat(parts).toString("utf8"), text.slice(10, 100_000));
    let lines = 0;
    assert.equal(await scanJsonlLines(file, () => true, () => void (lines += 1)), Buffer.byteLength(text));
    assert.equal(lines, 2000);
  });
});

describe("经 openRegularFile 打开的句柄都关上（数注入的 open 打开过、关上过的句柄）", () => {
  let dir = "";
  let file = "";
  let watched: WatchedOpens | null = null;
  const eio = (): Error => Object.assign(new Error("EIO: i/o error, read"), { code: "EIO", syscall: "read" });
  afterEach(async () => {
    watched?.restore();
    watched = null;
    if (dir !== "") await rm(dir, { recursive: true, force: true });
    dir = "";
  });
  async function lines(count: number): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "orbita-handles-"));
    file = join(dir, "s.jsonl");
    await writeFile(file, Array.from({ length: count }, (_, index) => JSON.stringify({ id: `r${String(index)}`, pad: "x".repeat(200) })).join("\n") + "\n");
  }

  test("readRegularFile 读成了：关上", async () => {
    await lines(3);
    watched = watchOpens(file);
    await readRegularFile(file);
    assert.equal(watched.handles.length, 1);
    assert.equal(await watched.open(), 0);
  });

  test("readRegularFile 读的时候出错：照抛，也关上", async () => {
    await lines(3);
    watched = watchOpens(file, { readFile: eio });
    await assert.rejects(readRegularFile(file), { code: "EIO" });
    assert.equal(watched.handles.length, 1);
    assert.equal(await watched.open(), 0);
  });

  test("openRegularFile 打开的不是普通文件（目录）：抛，也关上", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-handles-"));
    watched = watchOpens(dir);
    await assert.rejects(openRegularFile(dir), { code: "EISDIR" });
    assert.equal(watched.handles.length, 1);
    assert.equal(await watched.open(), 0);
  });

  test("流读到一半出错（第二次 read 抛 EIO）：读的人拿到错，句柄关上", async () => {
    await lines(4000);
    watched = watchOpens(file, { read: (n) => (n === 2 ? eio() : null) });
    await assert.rejects(async () => {
      for await (const chunk of await streamRegularFile(file, { highWaterMark: 64 * 1024 })) assert.ok(chunk !== undefined);
    }, { code: "EIO" });
    assert.equal(await watched.open(), 0);
  });

  test("流建不起来（createReadStream 当场抛）：照抛，句柄关上", async () => {
    await lines(3);
    const fsc = createRequire(import.meta.url)("node:fs") as typeof Fs;
    const realStream = fsc.createReadStream;
    fsc.createReadStream = ((...args: Parameters<typeof realStream>) => {
      if (String(args[0]) === file) throw new TypeError("options.start is not a number");
      return realStream(...args);
    }) as typeof realStream;
    syncBuiltinESMExports();
    watched = watchOpens(file);
    try {
      await assert.rejects(streamRegularFile(file), { name: "TypeError", message: "options.start is not a number" });
    } finally {
      fsc.createReadStream = realStream;
      syncBuiltinESMExports();
    }
    assert.equal(watched.handles.length, 1);
    assert.equal(await watched.open(), 0);
  });

  test("scanJsonlLines 读到一半出错：照抛，句柄关上", async () => {
    await lines(4000);
    watched = watchOpens(file, { read: (n) => (n === 2 ? eio() : null) });
    await assert.rejects(scanJsonlLines(file, () => true, () => undefined), { code: "EIO" });
    assert.equal(await watched.open(), 0);
  });

  test("读的人读了第一块就不读了（跳出 for await）：句柄关上", async () => {
    await lines(4000);
    watched = watchOpens(file);
    for await (const chunk of await streamRegularFile(file, { highWaterMark: 64 * 1024 })) {
      assert.ok(chunk !== undefined);
      break;
    }
    assert.equal(await watched.open(), 0);
  });

  test("流一次都没读就被销毁（读的人在第一块之前就出错）：这一版 Node 也关上句柄", async () => {
    await lines(3);
    watched = watchOpens(file);
    const stream = await streamRegularFile(file);
    stream.destroy(new Error("the consumer gave up before the first chunk"));
    stream.on("error", () => undefined);
    assert.equal(await watched.open(), 0, `Node ${process.version}`);
  });
});
