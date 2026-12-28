import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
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
  await writeFile(join(root, "docs", "guide.md"), "guide");
  await writeFile(join(root, "src", "guide-helper.ts"), "guide");
  await writeFile(join(root, "src", "other.ts"), "other");
  await writeFile(join(root, "node_modules", "pkg", "guide-no.ts"), "no");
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
    assert.equal(result.truncated, false);
    assert.ok(result.hits.every((hit) => !hit.relativePath.includes("node_modules") && !hit.relativePath.includes("guide-link")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fs:search limit 与 truncated 如实截断", async () => {
  const { root, roots, request } = await fixture();
  try {
    const result = await searchFiles(roots, { ...request, limit: 1 }, new AbortController().signal);
    assert.equal(result.hits.length, 1);
    assert.equal(result.truncated, true);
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
