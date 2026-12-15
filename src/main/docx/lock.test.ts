/**
 * `~$` 占用文件的命名兼容：三种候选名、别的文档的锁不拦、读不出来不当作没锁。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { docxLockNames, findDocxLock } from "./lock.ts";

let dir = "";
let path = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-docx-lock-"));
  path = join(dir, "paper.docx");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("docxLockNames", () => {
  test("三种 Word 命名都算这份文档的候选锁名", () => {
    assert.deepEqual(docxLockNames(path), ["~$paper.docx", "~$aper.docx", "~$per.docx"]);
  });

  test("短文件名也按同一条规则产生候选（不越界、不重复）", () => {
    assert.deepEqual(docxLockNames(join(dir, "a.docx")), ["~$a.docx", "~$.docx", "~$docx"]);
  });
});

describe("findDocxLock", () => {
  test("没有锁文件：null", async () => {
    await writeFile(path, "bytes");
    assert.equal(await findDocxLock(path), null);
  });

  test("完整名 / 截一个字符 / 截两个字符任一种存在都算占用", async () => {
    for (const name of ["~$paper.docx", "~$aper.docx", "~$per.docx"]) {
      await writeFile(join(dir, name), "owner");
      assert.equal(await findDocxLock(path), name);
      await rm(join(dir, name));
    }
  });

  test("别的文档的锁不该拦住这份", async () => {
    await writeFile(path, "bytes");
    await writeFile(join(dir, "~$other.docx"), "owner");
    assert.equal(await findDocxLock(path), null);
  });

  test("同目录不存在：null（不抛）", async () => {
    assert.equal(await findDocxLock(join(dir, "nope", "paper.docx")), null);
    await mkdir(join(dir, "nope"));
    assert.equal(await findDocxLock(join(dir, "nope", "paper.docx")), null);
  });
});
