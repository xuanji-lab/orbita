import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOBILE_ATTACHMENT, type AttachmentChunkParams } from "../../shared/mobile.ts";
import { MobileAttachments } from "./attachments.ts";

const SESSION = "0199a0aa-6bb0-7cc0-8000-00000000abcd";

/** 一个临时附件根：`<tmp>/<session>.attachments`（与 SessionStore 的命名一致） */
async function withRoot(fn: (root: string, attachments: MobileAttachments) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-attachments-"));
  const root = join(dir, `${SESSION}.attachments`);
  try {
    await fn(root, new MobileAttachments({ attachmentsRoot: () => root }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const chunkParams = (name: string, offset: number, length: number): AttachmentChunkParams => ({ sessionId: SESSION, name, offset, length });

/** Windows 上文件符号链接要管理员；目录 junction 不要。建不了就跳过这条用例并说明 */
async function linkDir(t: TestContext, target: string, path: string): Promise<boolean> {
  try {
    await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      t.skip(`系统不允许创建符号链接（${code}），这条留待有权限的环境验`);
      return false;
    }
    throw cause;
  }
}

describe("attachments.list：列本会话的附件", () => {
  test("目录不存在是空态，不是错误", async () => {
    await withRoot(async (root, attachments) => {
      assert.deepEqual(await attachments.list(SESSION), { attachments: [], truncated: false });
      // 附件根成了一个文件：同样当空，不抛
      await writeFile(root, "not a directory");
      assert.deepEqual(await attachments.list(SESSION), { attachments: [], truncated: false });
    });
  });

  test("顶层图片与两层的外部文件副本：kind / mime / size / displayName 都对", async () => {
    await withRoot(async (root, attachments) => {
      await mkdir(join(root, "0b1fa2c3-0000-4000-8000-000000000001"), { recursive: true });
      await writeFile(join(root, "9f8e7d6c-0000-4000-8000-000000000002.png"), Buffer.alloc(17, 1));
      await writeFile(join(root, "0b1fa2c3-0000-4000-8000-000000000001", "photo.WEBP"), Buffer.alloc(23, 2));
      await writeFile(join(root, "0b1fa2c3-0000-4000-8000-000000000001", "notes.txt"), "hello");

      const result = await attachments.list(SESSION);
      assert.equal(result.truncated, false);
      assert.deepEqual(
        result.attachments.map((entry) => [entry.name, entry.displayName, entry.kind, entry.mime, entry.size]),
        [
          ["0b1fa2c3-0000-4000-8000-000000000001/notes.txt", "notes.txt", "file", null, 5],
          ["0b1fa2c3-0000-4000-8000-000000000001/photo.WEBP", "photo.WEBP", "image", "image/webp", 23],
          ["9f8e7d6c-0000-4000-8000-000000000002.png", "9f8e7d6c-0000-4000-8000-000000000002.png", "image", "image/png", 17],
        ],
      );
      for (const entry of result.attachments) {
        assert.ok(Number.isInteger(entry.modifiedAt) && entry.modifiedAt > 0, `${entry.name} 的 modifiedAt`);
        assert.ok(!entry.name.includes("\\"), "路径统一用 /");
      }
    });
  });

  test("目录最多三层：第四层的文件不列，truncated 如实置真", async () => {
    await withRoot(async (root, attachments) => {
      await mkdir(join(root, "d1", "d2", "d3", "d4"), { recursive: true });
      await writeFile(join(root, "d1", "d2", "d3", "kept.png"), "x");
      await writeFile(join(root, "d1", "d2", "d3", "d4", "too-deep.png"), "x");
      const result = await attachments.list(SESSION);
      assert.deepEqual(result.attachments.map((entry) => entry.name), ["d1/d2/d3/kept.png"]);
      assert.equal(result.truncated, true);
    });
  });

  test("最多 200 个：正好 200 不截断，多一个就截断并只给前 200", async () => {
    await withRoot(async (root, attachments) => {
      await mkdir(root, { recursive: true });
      for (let index = 0; index < MOBILE_ATTACHMENT.maxFiles; index += 1) {
        await writeFile(join(root, `f${String(index).padStart(3, "0")}.bin`), "x");
      }
      const exact = await attachments.list(SESSION);
      assert.equal(exact.attachments.length, MOBILE_ATTACHMENT.maxFiles);
      assert.equal(exact.truncated, false);

      await writeFile(join(root, "f999.bin"), "x");
      const over = await attachments.list(SESSION);
      assert.equal(over.attachments.length, MOBILE_ATTACHMENT.maxFiles);
      assert.equal(over.truncated, true);
      assert.equal(over.attachments[0]?.name, "f000.bin");
      assert.equal(over.attachments.at(-1)?.name, "f199.bin");
    });
  });

  test("符号链接不跟：链接目录及其里的文件都不列", async (t) => {
    await withRoot(async (root, attachments) => {
      const outside = await mkdtemp(join(tmpdir(), "orbita-attachments-outside-"));
      try {
        await writeFile(join(outside, "secret.png"), "outside");
        await mkdir(root, { recursive: true });
        await writeFile(join(root, "own.png"), "inside");
        if (!(await linkDir(t, outside, join(root, "linked")))) return;
        const result = await attachments.list(SESSION);
        assert.deepEqual(result.attachments.map((entry) => entry.name), ["own.png"]);
        assert.equal(result.truncated, false);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });
});

describe("attachments.chunk：只读图片的一片", () => {
  test("分片读：offset/eof 正确，结果与原文逐字节一致", async () => {
    await withRoot(async (root, attachments) => {
      await mkdir(root, { recursive: true });
      const content = Buffer.alloc(200_000);
      for (let index = 0; index < content.length; index += 1) content[index] = index % 251;
      await writeFile(join(root, "shot.png"), content);

      const first = await attachments.chunk(SESSION, chunkParams("shot.png", 0, MOBILE_ATTACHMENT.chunkBytes));
      assert.ok(first.ok);
      assert.equal(first.result.mime, "image/png");
      assert.equal(first.result.size, content.length);
      assert.equal(first.result.offset, 0);
      assert.equal(first.result.eof, false);
      assert.deepEqual(Buffer.from(first.result.bytes, "base64"), content.subarray(0, MOBILE_ATTACHMENT.chunkBytes));

      const last = await attachments.chunk(SESSION, chunkParams("shot.png", 3 * MOBILE_ATTACHMENT.chunkBytes, MOBILE_ATTACHMENT.chunkBytes));
      assert.ok(last.ok);
      assert.equal(last.result.offset, 196_608);
      assert.equal(last.result.eof, true);
      assert.deepEqual(Buffer.from(last.result.bytes, "base64"), content.subarray(196_608));

      // offset 越过文件末尾：夹到末尾，空片 + eof
      const beyond = await attachments.chunk(SESSION, chunkParams("shot.png", 999_999, 1024));
      assert.ok(beyond.ok);
      assert.equal(beyond.result.offset, content.length);
      assert.equal(beyond.result.bytes, "");
      assert.equal(beyond.result.eof, true);

      // length 超过契约上限（正常由入参校验拦住）：核心也夹到 64 KiB
      const wide = await attachments.chunk(SESSION, chunkParams("shot.png", 0, MOBILE_ATTACHMENT.chunkBytes * 2));
      assert.ok(wide.ok);
      assert.equal(Buffer.from(wide.result.bytes, "base64").length, MOBILE_ATTACHMENT.chunkBytes);
    });
  });

  test("非图片回 unavailable；超大图片回 too_large", async () => {
    await withRoot(async (root, attachments) => {
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "notes.txt"), "hello");
      const text = await attachments.chunk(SESSION, chunkParams("notes.txt", 0, 16));
      assert.equal(text.ok, false);
      if (!text.ok) assert.equal(text.code, "unavailable");

      const handle = await open(join(root, "big.png"), "w");
      await handle.truncate(MOBILE_ATTACHMENT.imageMaxBytes + 1);
      await handle.close();
      const big = await attachments.chunk(SESSION, chunkParams("big.png", 0, 1024));
      assert.equal(big.ok, false);
      if (!big.ok) assert.equal(big.code, "too_large");
    });
  });

  test("路径穿越、绝对路径、反斜杠、点段一律 bad_request", async () => {
    await withRoot(async (_root, attachments) => {
      for (const name of ["../x.png", "../../x.png", "/etc/passwd", "a\\b.png", "a/./b.png", "a//b.png", "./a.png", "", "C:/x.png"]) {
        const outcome = await attachments.chunk(SESSION, chunkParams(name, 0, 16));
        assert.equal(outcome.ok, false, name);
        if (!outcome.ok) assert.equal(outcome.code, "bad_request", name);
      }
    });
  });

  test("符号链接拒绝：叶子是链接回 unavailable，祖先目录是链接（解析到根外）回 bad_request", async (t) => {
    await withRoot(async (root, attachments) => {
      const outside = await mkdtemp(join(tmpdir(), "orbita-attachments-outside-"));
      try {
        await writeFile(join(outside, "secret.png"), "outside");
        await mkdir(root, { recursive: true });
        if (!(await linkDir(t, outside, join(root, "leaf.png")))) return;
        const leaf = await attachments.chunk(SESSION, chunkParams("leaf.png", 0, 16));
        assert.equal(leaf.ok, false);
        if (!leaf.ok) assert.equal(leaf.code, "unavailable");

        if (!(await linkDir(t, outside, join(root, "linked")))) return;
        const ancestor = await attachments.chunk(SESSION, chunkParams("linked/secret.png", 0, 16));
        assert.equal(ancestor.ok, false);
        if (!ancestor.ok) assert.equal(ancestor.code, "bad_request");
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  test("附件不存在回 not_found；根不存在同样", async () => {
    await withRoot(async (root, attachments) => {
      const missingRoot = await attachments.chunk(SESSION, chunkParams("x.png", 0, 16));
      assert.equal(missingRoot.ok, false);
      if (!missingRoot.ok) assert.equal(missingRoot.code, "not_found");

      await mkdir(root, { recursive: true });
      const missingFile = await attachments.chunk(SESSION, chunkParams("x.png", 0, 16));
      assert.equal(missingFile.ok, false);
      if (!missingFile.ok) assert.equal(missingFile.code, "not_found");

      // 名字指到一个目录：也当「没有这个附件」
      await mkdir(join(root, "folder.png"));
      const directory = await attachments.chunk(SESSION, chunkParams("folder.png", 0, 16));
      assert.equal(directory.ok, false);
      if (!directory.ok) assert.equal(directory.code, "not_found");
    });
  });
});
