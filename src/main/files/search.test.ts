import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FileRoot, FileSearchRequest } from "../../shared/files.ts";
import { searchFiles } from "./search.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "orbita-search-"));
  await mkdir(join(root, "docs"));
  await mkdir(join(root, "src"));
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(root, "target"));
  await mkdir(join(root, "__pycache__"));
  await writeFile(join(root, "docs", "guide.md"), "guide");
  await writeFile(join(root, "src", "guide-helper.ts"), "guide");
  await writeFile(join(root, "src", "other.ts"), "other");
  await writeFile(join(root, "node_modules", "pkg", "guide-no.ts"), "no");
  await writeFile(join(root, "target", "guide-build.ts"), "no");
  await writeFile(join(root, "__pycache__", "guide-cache.py"), "no");
  await symlink(join(root, "docs", "guide.md"), join(root, "src", "guide-link.md"));
  const roots: FileRoot[] = [{ kind: "workspace", label: "test", path: root, exists: true }];
  const request: FileSearchRequest = { sessionId: null, workspaceId: null, requestId: "r", root, query: "guide" };
  return { root, roots, request };
}

test("fs:search 按相对路径命中、文件名优先、忽略重目录与 symlink", async () => {
  const { root, roots, request } = await fixture();
  try {
    const result = await searchFiles(roots, request, new AbortController().signal);
    assert.deepEqual(result.hits.map((hit) => hit.relativePath), ["docs/guide.md", "src/guide-helper.ts"]);
    assert.deepEqual(result.hits.map((hit) => hit.path), [join(root, "docs", "guide.md"), join(root, "src", "guide-helper.ts")]);
    assert.equal(result.truncated, false);
    assert.ok(result.hits.every((hit) => !hit.relativePath.includes("node_modules") && !hit.relativePath.includes("guide-link")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fs:search 返回请求根前缀，symlink 工作区与文件面板使用同一套路径", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orbita-search-real-"));
  const alias = `${root}-alias`;
  try {
    await writeFile(join(root, "needle.txt"), "needle");
    try {
      await symlink(root, alias, "dir");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") {
        context.skip("当前用户不能创建目录 symlink");
        return;
      }
      throw error;
    }
    const roots: FileRoot[] = [{ kind: "workspace", label: "alias", path: alias, exists: true }];
    const request: FileSearchRequest = { sessionId: null, workspaceId: null, requestId: "r", root: alias, query: "needle" };
    const result = await searchFiles(roots, request, new AbortController().signal);
    assert.equal(result.hits[0]?.path, join(alias, "needle.txt"));
    assert.equal(result.hits[0]?.relativePath, "needle.txt");
  } finally {
    await unlink(alias).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("fs:search limit 与 truncated 如实截断，非法 limit 回默认值", async () => {
  const { root, roots, request } = await fixture();
  try {
    const result = await searchFiles(roots, { ...request, limit: 1 }, new AbortController().signal);
    assert.equal(result.hits.length, 1);
    assert.equal(result.truncated, true);
    const invalid = await searchFiles(roots, { ...request, limit: Number.NaN }, new AbortController().signal);
    assert.equal(invalid.hits.length, 2);
    assert.equal(invalid.truncated, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("命中到 1000 条上限只算结果截断，不误报工作区扫描预算耗尽", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbita-search-many-hits-"));
  try {
    await Promise.all(Array.from({ length: 1_100 }, (_, index) => writeFile(join(root, `mod-${index}.ts`), "x")));
    const roots: FileRoot[] = [{ kind: "workspace", label: "many", path: root, exists: true }];
    const request: FileSearchRequest = { sessionId: null, workspaceId: null, requestId: "r", root, query: "mod", limit: 200 };
    const result = await searchFiles(roots, request, new AbortController().signal);
    assert.equal(result.hits.length, 200);
    assert.equal(result.truncated, true);
    assert.equal(result.scanStopped, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fs:search 空查询不扫盘、根不在白名单直接拒绝", async () => {
  const { root, roots, request } = await fixture();
  try {
    assert.deepEqual(await searchFiles(roots, { ...request, query: "  " }, new AbortController().signal), { hits: [], truncated: false });
    await assert.rejects(searchFiles(roots, { ...request, root: join(root, "docs") }, new AbortController().signal));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fs:search 主动取消不是错误也不是零命中", async () => {
  const { root, roots, request } = await fixture();
  try {
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await searchFiles(roots, request, controller.signal), { hits: [], truncated: false, cancelled: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fs:search 按层轮转，不让同层重目录先吃光文件预算", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbita-search-wide-"));
  try {
    // 独立审查的原始考题：src 与 200 个重目录同层；普通 DFS / BFS 都可能在 src 前耗尽 20k。
    await mkdir(join(root, "src"));
    for (let index = 0; index < 5; index += 1) await writeFile(join(root, "src", `needle-${index}.ts`), "needle");
    await writeFile(join(root, "needle-root.md"), "needle");
    for (let dir = 0; dir < 200; dir += 1) {
      const parent = join(root, `pkg-${String(dir).padStart(3, "0")}`);
      await mkdir(parent);
      await Promise.all(Array.from({ length: 101 }, (_, file) => writeFile(join(parent, `mod-${dir}-${file}.ts`), "x")));
    }
    const roots: FileRoot[] = [{ kind: "workspace", label: "wide", path: root, exists: true }];
    const request: FileSearchRequest = { sessionId: null, workspaceId: null, requestId: "r", root, query: "needle" };
    const result = await searchFiles(roots, request, new AbortController().signal);
    assert.equal(result.hits.length, 6);
    assert.ok(result.hits.some((hit) => hit.relativePath === "needle-root.md"));
    assert.ok(result.hits.some((hit) => hit.relativePath === "src/needle-0.ts"));
    assert.equal(result.scanStopped, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fs:search 空目录树也有预算，扫描截断如实上报", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbita-search-dirs-"));
  try {
    for (let index = 0; index <= 5_000; index += 1) await mkdir(join(root, `empty-${index}`));
    const roots: FileRoot[] = [{ kind: "workspace", label: "dirs", path: root, exists: true }];
    const request: FileSearchRequest = { sessionId: null, workspaceId: null, requestId: "r", root, query: "needle" };
    const result = await searchFiles(roots, request, new AbortController().signal);
    assert.deepEqual(result.hits, []);
    assert.equal(result.truncated, true);
    assert.equal(result.scanStopped, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
