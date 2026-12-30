import { beforeEach, afterEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RETRY_DELAYS_MS, writeTextAtomic } from "./atomic-write.ts";
import { NO_PERMISSION_BITS } from "../shared/test-env.test-util.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-atomic-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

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

  /** 换上去那一步被拒 times 次（注入：Linux、macOS、Windows 上同一个意思） */
  function refuseRename(target: string, times: number, code: string): { count: () => number } {
    const real = fsp.rename;
    let refused = 0;
    mock.method(fsp, "rename", async (from: string, to: string) => {
      if (to === target && refused < times) {
        refused += 1;
        throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
      }
      return real(from, to);
    });
    syncBuiltinESMExports();
    return { count: () => refused };
  }
  const restore = (): void => {
    mock.restoreAll();
    syncBuiltinESMExports();
  };

  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    test(`换上去被拒（${code}）：重试的次数以内放开就写上；一直被拒则原件不动、不留临时文件、照原样抛`, async () => {
      const file = join(dir, "remote.json");
      await writeTextAtomic(file, "old\n");
      try {
        const passing = refuseRename(file, RETRY_DELAYS_MS.length, code);
        await writeTextAtomic(file, "new\n", { mode: 0o600, durable: true });
        assert.equal(passing.count(), RETRY_DELAYS_MS.length);
        assert.equal(await readFile(file, "utf8"), "new\n");
        restore();
        const stuck = refuseRename(file, Number.POSITIVE_INFINITY, code);
        await assert.rejects(writeTextAtomic(file, "newer\n", { mode: 0o600, durable: true }), (error: unknown) => (error as { code?: string }).code === code);
        assert.equal(stuck.count(), RETRY_DELAYS_MS.length + 1, "bounded");
        assert.equal(await readFile(file, "utf8"), "new\n", "the original is intact");
        assert.deepEqual(await readdir(dir), ["remote.json"], "no temp file left");
      } finally {
        restore();
      }
    });
  }

  test("给了权限位：落下的文件就是那个权限", { skip: NO_PERMISSION_BITS }, async () => {
    const file = join(dir, "secret");
    await writeTextAtomic(file, "k", { mode: 0o600, durable: true });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  });
});
