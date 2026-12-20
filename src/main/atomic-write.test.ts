/**
 * 原子写的真实文件系统行为：权限位保留、失败时原文件不变 + 临时文件清理、硬链接别名。
 * fsync 顺序与「按真实文件身份互斥」需要给 fs 打桩，放在 atomic-write-order.test.ts。
 */
import { beforeEach, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBytesAtomic, writeJsonAtomic, writeTextAtomic } from "./atomic-write.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-atomic-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const isWindows = process.platform === "win32";
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("writeTextAtomic", () => {
  test("正常路径：内容完整落盘，不留临时文件", async () => {
    const file = join(dir, "a.json");
    await writeTextAtomic(file, "hello\n");
    assert.equal(await readFile(file, "utf8"), "hello\n");
    assert.deepEqual(await readdir(dir), ["a.json"]);
  });

  test("并发写同一目标：落的是某一次的完整内容，无半截、无残留临时文件", async () => {
    // 随机后缀存在的理由就是这个场景——五个并发写不能互相踩掉对方的临时文件
    const file = join(dir, "a.json");
    const texts = ["一".repeat(10), "二".repeat(100), "三".repeat(1000), "四".repeat(50), "五".repeat(500)];
    await Promise.all(texts.map((text) => writeTextAtomic(file, text)));
    const final = await readFile(file, "utf8");
    assert.ok(texts.includes(final));
    assert.deepEqual(await readdir(dir), ["a.json"]);
  });

  test("非瞬时错误不无限重试：目标是目录时照原样抛（Windows 上走满三次退避后抛）", async () => {
    const asFile = join(dir, "occupied");
    await mkdir(asFile);
    await assert.rejects(writeTextAtomic(asFile, "x"));
    assert.deepEqual(await readdir(dir), ["occupied"]);
  });

  test("新目录按递归创建；JSON / 二进制走同一套原子路径", async () => {
    const jsonFile = join(dir, "nested", "deep", "a.json");
    await writeJsonAtomic(jsonFile, { a: 1 });
    assert.equal(await readFile(jsonFile, "utf8"), '{\n  "a": 1\n}\n');

    const binFile = join(dir, "nested", "deep", "a.bin");
    const bytes = new Uint8Array([0, 1, 2, 255]);
    await writeBytesAtomic(binFile, bytes);
    assert.deepEqual(new Uint8Array(await readFile(binFile)), bytes);
  });

  test("保留原文件权限位（POSIX 600 / 755；Windows 只承诺可写位不被抹掉）", async () => {
    const file = join(dir, "mode.txt");
    await writeFile(file, "old\n");

    if (isWindows) {
      await writeTextAtomic(file, "new\n");
      const mode = (await stat(file)).mode;
      assert.notEqual(mode & 0o200, 0, "Windows 上写完后文件应仍可写");
      return;
    }

    await chmod(file, 0o600);
    await writeTextAtomic(file, "new\n");
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    await chmod(file, 0o755);
    await writeTextAtomic(file, "新内容\n");
    assert.equal((await stat(file)).mode & 0o777, 0o755);
    assert.equal(await readFile(file, "utf8"), "新内容\n");
  });

  test("显式 mode 优先于原文件权限位（POSIX）", { skip: isWindows }, async () => {
    const file = join(dir, "explicit.txt");
    await writeFile(file, "old\n");
    await chmod(file, 0o600);
    await writeTextAtomic(file, "new\n", { mode: 0o640 });
    assert.equal((await stat(file)).mode & 0o777, 0o640);
  });

  test(
    "只读目标写失败：原文件一字不动、临时文件清掉、错误带结构化位置",
    { skip: isWindows ? false : isRoot },
    async () => {
      const file = join(dir, "readonly.txt");
      await writeFile(file, "old\n");

      if (isWindows) {
        // Windows：只读文件会让 rename 撞 EPERM（本机实测），正是「占用 / 权限」那一类
        await chmod(file, 0o444);
      } else {
        // POSIX：rename 只看目录权限，而已有文件本身可写；用只读目录造同类失败
        await chmod(dir, 0o555);
      }

      try {
        const error = await writeTextAtomic(file, "new\n").then(
          () => {
            assert.fail("只读目标不应写入成功");
          },
          (cause: unknown) => cause,
        );
        assert.ok(error instanceof Error, "应抛出 Error");
        assert.match(String((error as { code?: unknown }).code), /^(EPERM|EACCES|EBUSY)$/);
        const failure = (error as { atomicWrite?: { stage: string; tempRemoved: boolean; code: string | null } })
          .atomicWrite;
        assert.ok(failure !== undefined, "错误上应带 atomicWrite 结构");
        assert.ok(["temp", "fsync", "rename"].includes(failure.stage));
        assert.equal(failure.tempRemoved, true, "失败后临时文件应被清掉");
        assert.match(String(failure.code), /^(EPERM|EACCES|EBUSY)$/);

        assert.equal(await readFile(file, "utf8"), "old\n", "原文件内容不应改变");
        assert.deepEqual(await readdir(dir), ["readonly.txt"], "不应留下 *.tmp");
      } finally {
        if (isWindows) await chmod(file, 0o666);
        else await chmod(dir, 0o755);
      }
    },
  );

  test("硬链接别名：写其中一个路径不会写坏另一个链接（rename 换目录项，另一链接保留旧 inode）", async () => {
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    await writeFile(a, "old\n");
    await link(a, b);

    await writeTextAtomic(a, "new\n");
    assert.equal(await readFile(a, "utf8"), "new\n");
    assert.equal(await readFile(b, "utf8"), "old\n", "另一硬链接仍指向旧 inode");
    assert.deepEqual((await readdir(dir)).sort(), ["a.txt", "b.txt"]);
  });
});
