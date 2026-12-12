import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOBILE_ARTIFACT, type ArtifactChunkParams } from "../../shared/mobile.ts";
import { MobileArtifacts } from "./artifacts.ts";

const SESSION = "0199a0aa-6bb0-7cc0-8000-00000000abce";

/** 一个临时工作台：`<tmp>/workbenches/<session>`（与 SessionStore 的目录约定一致） */
async function withRoot(fn: (root: string, artifacts: MobileArtifacts) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-artifacts-"));
  const root = join(dir, "workbenches", SESSION);
  try {
    await fn(root, new MobileArtifacts({ workbenchPath: () => root }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const chunkParams = (name: string, offset: number, length: number): ArtifactChunkParams => ({ sessionId: SESSION, name, offset, length });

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

describe("artifacts.list：列会话工作台的产物", () => {
  test("工作台不存在 / 成了文件 / 成了链接：都是空态，不抛", async (t) => {
    await withRoot(async (root, artifacts) => {
      assert.deepEqual(await artifacts.list(SESSION), { artifacts: [], truncated: false });

      await mkdir(join(root, ".."), { recursive: true });
      await writeFile(root, "not a directory");
      assert.deepEqual(await artifacts.list(SESSION), { artifacts: [], truncated: false });
      await rm(root, { force: true });

      const outside = await mkdtemp(join(tmpdir(), "orbita-artifacts-outside-"));
      try {
        await writeFile(join(outside, "secret.md"), "outside");
        if (!(await linkDir(t, outside, root))) return;
        assert.deepEqual(await artifacts.list(SESSION), { artifacts: [], truncated: false });
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  test("嵌套文本 / 图片 / 未知文件：路径统一 /、kind / mime / displayName / size 都对", async () => {
    await withRoot(async (root, artifacts) => {
      await mkdir(join(root, "plans", "deep"), { recursive: true });
      await writeFile(join(root, "report.md"), "# 报告\n");
      await writeFile(join(root, "plans", "plan.md"), "# 计划\n");
      await writeFile(join(root, "plans", "deep", "notes.txt"), "hello");
      await writeFile(join(root, "plans", "shot.PNG"), Buffer.alloc(9, 3));
      await writeFile(join(root, "plans", "data.bin"), Buffer.alloc(5, 4));

      const result = await artifacts.list(SESSION);
      assert.equal(result.truncated, false);
      assert.deepEqual(
        result.artifacts.map((entry) => [entry.name, entry.displayName, entry.kind, entry.mime, entry.size]),
        [
          ["plans/data.bin", "data.bin", "file", null, 5],
          ["plans/deep/notes.txt", "notes.txt", "text", "text/plain", 5],
          ["plans/plan.md", "plan.md", "text", "text/markdown", 9],
          ["plans/shot.PNG", "shot.PNG", "image", "image/png", 9],
          ["report.md", "report.md", "text", "text/markdown", 9],
        ],
      );
      for (const entry of result.artifacts) {
        assert.ok(!entry.name.includes("\\"), "路径统一用 /");
        assert.ok(!entry.name.startsWith("/"), "不下发绝对路径");
        assert.ok(Number.isInteger(entry.modifiedAt) && entry.modifiedAt > 0, `${entry.name} 的 modifiedAt`);
      }
    });
  });

  test("目录最多四层：第五层的文件不列，truncated 如实置真", async () => {
    await withRoot(async (root, artifacts) => {
      await mkdir(join(root, "d1", "d2", "d3", "d4", "d5"), { recursive: true });
      await writeFile(join(root, "d1", "d2", "d3", "d4", "kept.md"), "x");
      await writeFile(join(root, "d1", "d2", "d3", "d4", "d5", "too-deep.md"), "x");
      const result = await artifacts.list(SESSION);
      assert.deepEqual(result.artifacts.map((entry) => entry.name), ["d1/d2/d3/d4/kept.md"]);
      assert.equal(result.truncated, true);
    });
  });

  test("最多 200 个：正好 200 不截断，多一个就截断并只给前 200", async () => {
    await withRoot(async (root, artifacts) => {
      await mkdir(root, { recursive: true });
      for (let index = 0; index < MOBILE_ARTIFACT.maxFiles; index += 1) {
        await writeFile(join(root, `f${String(index).padStart(3, "0")}.md`), "x");
      }
      const exact = await artifacts.list(SESSION);
      assert.equal(exact.artifacts.length, MOBILE_ARTIFACT.maxFiles);
      assert.equal(exact.truncated, false);

      await writeFile(join(root, "f999.md"), "x");
      const over = await artifacts.list(SESSION);
      assert.equal(over.artifacts.length, MOBILE_ARTIFACT.maxFiles);
      assert.equal(over.truncated, true);
      assert.equal(over.artifacts[0]?.name, "f000.md");
      assert.equal(over.artifacts.at(-1)?.name, "f199.md");
    });
  });

  test("符号链接不跟：链接目录及其里的文件都不列", async (t) => {
    await withRoot(async (root, artifacts) => {
      const outside = await mkdtemp(join(tmpdir(), "orbita-artifacts-outside-"));
      try {
        await writeFile(join(outside, "secret.md"), "outside");
        await mkdir(root, { recursive: true });
        await writeFile(join(root, "own.md"), "inside");
        if (!(await linkDir(t, outside, join(root, "linked")))) return;
        const result = await artifacts.list(SESSION);
        assert.deepEqual(result.artifacts.map((entry) => entry.name), ["own.md"]);
        assert.equal(result.truncated, false);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });
});

describe("artifacts.chunk：任意产物文件的一片", () => {
  test("分片读：offset/eof 正确，结果与原文逐字节一致；文本与未知文件的 mime", async () => {
    await withRoot(async (root, artifacts) => {
      await mkdir(root, { recursive: true });
      const content = Buffer.alloc(200_000);
      for (let index = 0; index < content.length; index += 1) content[index] = index % 251;
      await writeFile(join(root, "report.md"), content);
      await writeFile(join(root, "blob.bin"), content);

      const first = await artifacts.chunk(SESSION, chunkParams("report.md", 0, MOBILE_ARTIFACT.chunkBytes));
      assert.ok(first.ok);
      assert.equal(first.result.mime, "text/markdown");
      assert.equal(first.result.size, content.length);
      assert.equal(first.result.offset, 0);
      assert.equal(first.result.eof, false);
      assert.deepEqual(Buffer.from(first.result.bytes, "base64"), content.subarray(0, MOBILE_ARTIFACT.chunkBytes));

      const last = await artifacts.chunk(SESSION, chunkParams("report.md", 3 * MOBILE_ARTIFACT.chunkBytes, MOBILE_ARTIFACT.chunkBytes));
      assert.ok(last.ok);
      assert.equal(last.result.offset, 196_608);
      assert.equal(last.result.eof, true);
      assert.deepEqual(Buffer.from(last.result.bytes, "base64"), content.subarray(196_608));

      // offset 越过文件末尾：夹到末尾，空片 + eof
      const beyond = await artifacts.chunk(SESSION, chunkParams("report.md", 999_999, 1024));
      assert.ok(beyond.ok);
      assert.equal(beyond.result.offset, content.length);
      assert.equal(beyond.result.bytes, "");
      assert.equal(beyond.result.eof, true);

      // length 超过契约上限（正常由入参校验拦住）：核心也夹到 64 KiB
      const wide = await artifacts.chunk(SESSION, chunkParams("report.md", 0, MOBILE_ARTIFACT.chunkBytes * 2));
      assert.ok(wide.ok);
      assert.equal(Buffer.from(wide.result.bytes, "base64").length, MOBILE_ARTIFACT.chunkBytes);

      // 认不出的扩展名：mime 至少是 application/octet-stream，照样能读
      const blob = await artifacts.chunk(SESSION, chunkParams("blob.bin", 0, 16));
      assert.ok(blob.ok);
      assert.equal(blob.result.mime, "application/octet-stream");
      assert.deepEqual(Buffer.from(blob.result.bytes, "base64"), content.subarray(0, 16));
    });
  });

  test("超过 50 MB 回 too_large；正好 50 MB 仍可读", async () => {
    await withRoot(async (root, artifacts) => {
      await mkdir(root, { recursive: true });
      const big = await open(join(root, "big.bin"), "w");
      await big.truncate(MOBILE_ARTIFACT.maxFileBytes + 1);
      await big.close();
      const over = await artifacts.chunk(SESSION, chunkParams("big.bin", 0, 1024));
      assert.equal(over.ok, false);
      if (!over.ok) assert.equal(over.code, "too_large");

      const exact = await open(join(root, "exact.bin"), "w");
      await exact.truncate(MOBILE_ARTIFACT.maxFileBytes);
      await exact.close();
      const ok = await artifacts.chunk(SESSION, chunkParams("exact.bin", 0, 1024));
      assert.ok(ok.ok);
      assert.equal(ok.result.size, MOBILE_ARTIFACT.maxFileBytes);
      assert.equal(ok.result.eof, false);
    });
  });

  test("路径穿越、绝对路径、反斜杠、点段、超长一律 bad_request", async () => {
    await withRoot(async (_root, artifacts) => {
      for (const name of ["../x.md", "../../x.md", "/etc/passwd", "a\\b.md", "a/./b.md", "a//b.md", "./a.md", "", "C:/x.md"]) {
        const outcome = await artifacts.chunk(SESSION, chunkParams(name, 0, 16));
        assert.equal(outcome.ok, false, JSON.stringify(name));
        if (!outcome.ok) assert.equal(outcome.code, "bad_request", JSON.stringify(name));
      }
      const long = await artifacts.chunk(SESSION, chunkParams("x".repeat(MOBILE_ARTIFACT.nameMax + 1), 0, 16));
      assert.equal(long.ok, false);
      if (!long.ok) assert.equal(long.code, "bad_request");
    });
  });

  test("符号链接拒绝：叶子是链接回 not_found，祖先目录是链接（解析到根外）回 bad_request", async (t) => {
    await withRoot(async (root, artifacts) => {
      const outside = await mkdtemp(join(tmpdir(), "orbita-artifacts-outside-"));
      try {
        await writeFile(join(outside, "secret.md"), "outside");
        await mkdir(root, { recursive: true });
        if (!(await linkDir(t, outside, join(root, "leaf.md")))) return;
        const leaf = await artifacts.chunk(SESSION, chunkParams("leaf.md", 0, 16));
        assert.equal(leaf.ok, false);
        if (!leaf.ok) assert.equal(leaf.code, "not_found");

        if (!(await linkDir(t, outside, join(root, "linked")))) return;
        const ancestor = await artifacts.chunk(SESSION, chunkParams("linked/secret.md", 0, 16));
        assert.equal(ancestor.ok, false);
        if (!ancestor.ok) assert.equal(ancestor.code, "bad_request");
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  test("产物不存在 / 根不存在 / 名字指到目录：都是 not_found", async () => {
    await withRoot(async (root, artifacts) => {
      const missingRoot = await artifacts.chunk(SESSION, chunkParams("x.md", 0, 16));
      assert.equal(missingRoot.ok, false);
      if (!missingRoot.ok) assert.equal(missingRoot.code, "not_found");

      await mkdir(root, { recursive: true });
      const missingFile = await artifacts.chunk(SESSION, chunkParams("x.md", 0, 16));
      assert.equal(missingFile.ok, false);
      if (!missingFile.ok) assert.equal(missingFile.code, "not_found");

      await mkdir(join(root, "folder.md"));
      const directory = await artifacts.chunk(SESSION, chunkParams("folder.md", 0, 16));
      assert.equal(directory.ok, false);
      if (!directory.ok) assert.equal(directory.code, "not_found");
    });
  });
});
