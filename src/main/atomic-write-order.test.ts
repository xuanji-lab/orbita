/**
 * 原子写的时序与互斥：给 `node:fs/promises` 打桩（`--experimental-test-module-mocks`），
 * 记录 open / writeFile / chmod / fsync / rename / unlink 的先后。
 *
 * 真实文件系统只能看到「最终内容」，看不到「临时文件 fsync 有没有发生在 rename 之前」，
 * 也看不到「两个别名写者有没有并行」——这两条只能在这里验：
 * 1. P0-1：临时文件 sync 在 rename 之前；rename 之后对目录做 fsync 尝试（失败被吞掉）；
 * 2. P0-3：硬链接 / 大小写 / 分隔符 / 父目录链接别名并发写时，临界区并发数始终为 1。
 */
import { beforeEach, afterEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { FileHandle } from "node:fs/promises";
import * as realFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 全部在 mock.module 之前抓住真实函数：测试自己要读写真文件系统时不能走桩
const realOpen = realFs.open.bind(realFs);
const realRename = realFs.rename.bind(realFs);
const realUnlink = realFs.unlink.bind(realFs);
const realMkdir = realFs.mkdir.bind(realFs);
const realSymlink = realFs.symlink.bind(realFs);
const realWriteFile = realFs.writeFile.bind(realFs);
const realLink = realFs.link.bind(realFs);
const realReadFile = realFs.readFile.bind(realFs);
const realReaddir = realFs.readdir.bind(realFs);
const realMkdtemp = realFs.mkdtemp.bind(realFs);
const realRm = realFs.rm.bind(realFs);

interface FsEvent {
  op: string;
  path: string;
}

let events: FsEvent[] = [];
let activeTempOps = 0;
let maxActiveTempOps = 0;
const activeTempPaths = new Set<string>();
let currentDir = "";
let failDirectorySync = false;
let failTempSync = false;

const WRITE_DELAY_MS = 20;
const delay = (ms: number): Promise<void> => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

function record(op: string, path: string): void {
  events.push({ op, path });
}

function beginTempOp(tempPath: string): void {
  if (activeTempPaths.has(tempPath)) return;
  activeTempPaths.add(tempPath);
  activeTempOps += 1;
  maxActiveTempOps = Math.max(maxActiveTempOps, activeTempOps);
}

function endTempOp(tempPath: string): void {
  if (!activeTempPaths.delete(tempPath)) return;
  activeTempOps -= 1;
}

function wrapHandle(handle: FileHandle, path: string): FileHandle {
  return new Proxy(handle, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const name = String(prop);
      if (!["writeFile", "chmod", "chown", "sync", "close"].includes(name)) {
        return (value as (...args: unknown[]) => unknown).bind(target);
      }
      return async (...args: unknown[]): Promise<unknown> => {
        record(name, path);
        if (name === "writeFile") await delay(WRITE_DELAY_MS);
        if (name === "sync" && failDirectorySync && path === currentDir) {
          throw Object.assign(new Error("目录 fsync 在模拟平台上不可用"), { code: "EPERM" });
        }
        if (name === "sync" && failTempSync && path.endsWith(".tmp")) {
          throw Object.assign(new Error("模拟磁盘写入失败"), { code: "EIO" });
        }
        return (value as (...callArgs: unknown[]) => Promise<unknown>).apply(target, args);
      };
    },
  }) as FileHandle;
}

async function mockOpen(path: string, flags: string, mode?: number): Promise<FileHandle> {
  record("open", path);
  const handle = await realOpen(path, flags, mode);
  if (path.endsWith(".tmp")) beginTempOp(path);
  return wrapHandle(handle, path);
}

async function mockRename(from: string, to: string): Promise<void> {
  record("rename", from);
  try {
    // 把临界区拖长，没有锁时两个写者的窗口必然重叠
    await delay(WRITE_DELAY_MS);
    await realRename(from, to);
  } finally {
    endTempOp(from);
  }
}

async function mockUnlink(path: string): Promise<void> {
  record("unlink", path);
  endTempOp(path);
  await realUnlink(path);
}

mock.module("node:fs/promises", {
  namedExports: { ...realFs, open: mockOpen, rename: mockRename, unlink: mockUnlink },
});

const { writeTextAtomic } = await import("./atomic-write.ts");

let dir = "";

beforeEach(async () => {
  dir = await realMkdtemp(join(tmpdir(), "orbita-atomic-order-"));
  currentDir = dir;
  events = [];
  activeTempOps = 0;
  maxActiveTempOps = 0;
  activeTempPaths.clear();
  failDirectorySync = false;
  failTempSync = false;
});
afterEach(async () => {
  await realRm(dir, { recursive: true, force: true });
});

const indexOf = (op: string, path: string): number => events.findIndex((e) => e.op === op && e.path === path);

describe("原子写时序", () => {
  test("临时文件先 fsync 再 rename，rename 后对目录做 fsync 尝试", async () => {
    const file = join(dir, "order.json");
    await writeTextAtomic(file, "payload\n");

    const tempPath = events.find((e) => e.op === "open" && e.path.endsWith(".tmp"))?.path;
    assert.ok(tempPath !== undefined, "应创建临时文件");
    const writeIndex = indexOf("writeFile", tempPath);
    const syncIndex = indexOf("sync", tempPath);
    const renameIndex = indexOf("rename", tempPath);

    assert.ok(writeIndex >= 0, "应写入临时文件");
    assert.ok(syncIndex > writeIndex, "fsync 应在写入之后");
    assert.ok(renameIndex > syncIndex, "rename 必须在临时文件 fsync 之后");

    const dirOpenIndex = indexOf("open", dir);
    assert.ok(dirOpenIndex > renameIndex, "rename 之后应尝试打开目录做 fsync");
    assert.equal(await realReadFile(file, "utf8"), "payload\n");
  });

  test("临时文件 fsync 失败时绝不 rename：原文件不变、临时文件清掉、错误标在 fsync 阶段", async () => {
    const file = join(dir, "fsync-fail.json");
    await realWriteFile(file, "old\n");
    failTempSync = true;

    const error = await writeTextAtomic(file, "new\n").then(
      () => {
        assert.fail("fsync 失败不应写入成功");
      },
      (cause: unknown) => cause,
    );
    const failure = (error as { atomicWrite?: { stage: string; tempRemoved: boolean; code: string | null } })
      .atomicWrite;
    assert.equal(failure?.stage, "fsync");
    assert.equal(failure?.tempRemoved, true);
    assert.equal(failure?.code, "EIO");
    assert.equal(events.some((e) => e.op === "rename"), false, "fsync 失败后不能 rename");
    assert.equal(await realReadFile(file, "utf8"), "old\n");
    assert.deepEqual((await realReaddir(dir)).sort(), ["fsync-fail.json"], "不应留下 *.tmp");
  });

  test("目录 fsync 失败不影响写入结果（Windows 上这条分支基本必然失败）", async () => {
    failDirectorySync = true;
    const file = join(dir, "dir-sync.json");
    await writeTextAtomic(file, "still ok\n");
    assert.equal(await realReadFile(file, "utf8"), "still ok\n");
    assert.ok(indexOf("sync", dir) >= 0, "应尝试过目录 fsync");
    assert.deepEqual((await realReaddir(dir)).sort(), ["dir-sync.json"]);
  });
});

describe("按真实文件身份互斥", () => {
  test("硬链接别名写者串行：dev + ino 相同即同一个锁", async () => {
    const a = join(dir, "a.json");
    const b = join(dir, "b.json");
    await realWriteFile(a, "old\n");
    await realLink(a, b);
    maxActiveTempOps = 0;

    await Promise.all([writeTextAtomic(a, "AAA\n"), writeTextAtomic(b, "BBB\n")]);
    assert.equal(maxActiveTempOps, 1, "硬链接两个路径不能并行进入临界区");
  });

  test("大小写变体（Windows / macOS）串行：文件还不存在时靠归一化的 path 键", { skip: process.platform === "linux" }, async () => {
    const upper = join(dir, "Case.json");
    const lower = join(dir, "case.json");
    maxActiveTempOps = 0;

    await Promise.all([writeTextAtomic(upper, "AAA\n"), writeTextAtomic(lower, "BBB\n")]);
    assert.equal(maxActiveTempOps, 1, "大小写变体不能并行进入临界区");
  });

  test("分隔符变体串行：path.resolve 归一后再取锁", async () => {
    const canonical = join(dir, "sep.json");
    const variant = process.platform === "win32" ? `${dir}\\sep.json` : `${dir}//sep.json`;
    maxActiveTempOps = 0;

    await Promise.all([writeTextAtomic(canonical, "AAA\n"), writeTextAtomic(variant, "BBB\n")]);
    assert.equal(maxActiveTempOps, 1, "分隔符变体不能并行进入临界区");
  });

  test("父目录是目录链接时串行：文件不存在，用 realpath(父目录) 兜底", async (context) => {
    const realDir = join(dir, "real");
    const aliasDir = join(dir, "alias");
    await realMkdir(realDir);
    try {
      await realSymlink(realDir, aliasDir, process.platform === "win32" ? "junction" : "dir");
    } catch {
      context.skip("当前环境不能创建目录链接（权限 / 文件系统限制）");
      return;
    }
    maxActiveTempOps = 0;

    await Promise.all([
      writeTextAtomic(join(aliasDir, "same.json"), "AAA\n"),
      writeTextAtomic(join(realDir, "same.json"), "BBB\n"),
    ]);
    assert.equal(maxActiveTempOps, 1, "同一真实文件经链接别名写入不能并行");
  });
});
