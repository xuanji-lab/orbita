/**
 * OfficeCLI 同目录暂存清理：名字边界（只认本文件的 batch-uuid 形态）+ 只删本次新出现的文件。
 * 真名实测：`book.xlsx` → `.book.batch-<32 位 hex>.xlsx`（见 temp-sweep.ts 顶注释）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isOfficeBatchTemp,
  officeBatchTempMatcher,
  snapshotOfficeBatchTemps,
  sweepOfficeBatchTemps,
} from "./temp-sweep.ts";

const HEX32 = "9a82d29d256847f19129c02f7e563348";
const DASHED = "9a82d29d-2568-47f1-9129-c02f7e563348";

describe("officeBatchTempMatcher", () => {
  test("认：本文件的隐藏暂存（32 位 hex，实测形态；带连字符的 uuid 也认）", () => {
    assert.equal(isOfficeBatchTemp("/ws/book.xlsx", `.book.batch-${HEX32}.xlsx`), true);
    assert.equal(isOfficeBatchTemp("/ws/book.xlsx", `.book.batch-${DASHED}.xlsx`), true);
    // 多段文件名：stem 是去掉最后一个扩展名的整段
    assert.equal(isOfficeBatchTemp("/ws/my.paper.xlsx", `.my.paper.batch-${HEX32}.xlsx`), true);
    // Windows 文件系统不区分大小写
    assert.equal(isOfficeBatchTemp("/ws/book.xlsx", `.BOOK.batch-${HEX32.toUpperCase()}.XLSX`), true);
  });

  test("拒：别的文件、别的扩展名、非隐藏、uuid 形态不对", () => {
    const file = "/ws/book.xlsx";
    assert.equal(isOfficeBatchTemp(file, `.book2.batch-${HEX32}.xlsx`), false);
    assert.equal(isOfficeBatchTemp(file, `.other.batch-${HEX32}.xlsx`), false);
    assert.equal(isOfficeBatchTemp(file, `.book.batch-${HEX32}.xls`), false);
    assert.equal(isOfficeBatchTemp(file, `book.batch-${HEX32}.xlsx`), false, "不隐藏的不认");
    assert.equal(isOfficeBatchTemp(file, `.book.batch-${HEX32.slice(1)}.xlsx`), false, "31 位不算 uuid");
    assert.equal(isOfficeBatchTemp(file, `.book.batch-${HEX32}.xlsx.bak`), false);
    assert.equal(isOfficeBatchTemp(file, `.book.batch-not-a-uuid.xlsx`), false);
    assert.equal(isOfficeBatchTemp(file, `.book.batch-${HEX32}.xlsx.tmp`), false);
    assert.equal(isOfficeBatchTemp(file, `.book.xlsx`), false, "文件自己不能被当成暂存");
  });

  test("正则对特殊文件名做字面量转义（不会把 . 当成任意字符）", () => {
    const matcher = officeBatchTempMatcher("/ws/a+b(c).xlsx");
    assert.equal(matcher.test(`.a+b(c).batch-${HEX32}.xlsx`), true);
    assert.equal(matcher.test(`.aXcYc.batch-${HEX32}.xlsx`), false);
  });
});

describe("snapshot + sweep", () => {
  test("只删本次新出现、匹配的普通文件；旧残留、无关文件、目录都不碰", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-office-temp-"));
    try {
      const file = join(dir, "book.xlsx");
      const old = `.book.batch-${"1".repeat(32)}.xlsx`;
      const fresh = `.book.batch-${"2".repeat(32)}.xlsx`;
      const dashed = `.book.batch-${DASHED}.xlsx`;
      await writeFile(file, "x");
      await writeFile(join(dir, old), "old");
      await writeFile(join(dir, "notes.txt"), "user file");
      await writeFile(join(dir, `.book.batch-${"3".repeat(32)}.xlsx.bak`), "bak");
      await mkdir(join(dir, `.book.batch-${"4".repeat(32)}.xlsx`));

      const before = await snapshotOfficeBatchTemps(file);
      assert.deepEqual([...before], [old], "快照只收本文件此刻已有的暂存");

      await writeFile(join(dir, fresh), "half");
      await writeFile(join(dir, dashed), "half");
      await writeFile(join(dir, "new-user-file.txt"), "new");
      const removed = await sweepOfficeBatchTemps(file, before);
      assert.deepEqual(removed.sort(), [dashed, fresh].sort());

      const names = (await readdir(dir)).sort();
      assert.deepEqual(names, [`.book.batch-${"3".repeat(32)}.xlsx.bak`, `.book.batch-${"4".repeat(32)}.xlsx`, old, file.split(/[\\/]/).pop(), "new-user-file.txt", "notes.txt"].sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
