/**
 * 沙箱产物清单与安全打开（P0-1）的单测：分组、只认普通文件、真实路径边界。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { listSandboxFiles, openSandboxFile, sandboxDownloadsRoot } from "./sandbox-files.ts";

const created: string[] = [];

async function makeOut(): Promise<string> {
  const out = await mkdtemp(join(tmpdir(), "orbita-cu-files-"));
  created.push(out);
  return out;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("listSandboxFiles", () => {
  test("非 Windows：not-windows（下载只在 Windows 上有意义）", async () => {
    const out = await makeOut();
    const result = await listSandboxFiles({ outDir: out, platform: "darwin" });
    assert.deepEqual(result, { ok: false, code: "not-windows" });
  });

  test("目录还不存在：空清单，不是错误", async () => {
    const out = await makeOut();
    const result = await listSandboxFiles({ outDir: out, platform: "win32" });
    assert.deepEqual(result, { ok: true, files: [] });
  });

  test("下载与隔离分两组，按修改时间倒序，目录不列", async () => {
    const out = await makeOut();
    const root = sandboxDownloadsRoot(out);
    const run = join(root, "run1");
    await mkdir(join(run, "quarantine"), { recursive: true });
    await writeFile(join(run, "report.pdf"), "pdf", "utf8");
    await writeFile(join(run, "quarantine", "setup.exe"), "MZ", "utf8");
    await mkdir(join(run, "nested"), { recursive: true });
    const result = await listSandboxFiles({ outDir: out, platform: "win32" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const names = result.files.map((file) => file.name).sort();
    assert.deepEqual(names, ["report.pdf", "setup.exe"]);
    const download = result.files.find((file) => file.name === "report.pdf");
    assert.equal(download?.kind, "downloads");
    assert.equal(download?.label, "run1");
    assert.equal(download?.size, 3);
    assert.equal(result.files.find((file) => file.name === "setup.exe")?.kind, "quarantine");
  });
});

describe("openSandboxFile", () => {
  test("根内的普通文件：交给 open（真实路径）", async () => {
    const out = await makeOut();
    const root = sandboxDownloadsRoot(out);
    const file = join(root, "run1", "a.txt");
    await mkdir(join(root, "run1"), { recursive: true });
    await writeFile(file, "x", "utf8");
    const opened: string[] = [];
    const result = await openSandboxFile(
      { outDir: out, openPath: async (path) => { opened.push(path); return ""; } },
      file,
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(opened.length, 1);
  });

  test("根外路径：outer，连 open 都不调", async () => {
    const out = await makeOut();
    const outside = join(out, "secrets.json");
    await writeFile(outside, "{}", "utf8");
    let called = false;
    const result = await openSandboxFile(
      { outDir: out, openPath: async () => { called = true; return ""; } },
      outside,
    );
    assert.deepEqual(result, { ok: false, code: "outside" });
    assert.equal(called, false);
  });

  test("目录：outside（只接受普通文件）", async () => {
    const out = await makeOut();
    const dir = join(sandboxDownloadsRoot(out), "run1");
    await mkdir(dir, { recursive: true });
    const result = await openSandboxFile({ outDir: out, openPath: async () => "" }, dir);
    assert.deepEqual(result, { ok: false, code: "outside" });
  });

  test("不存在：missing", async () => {
    const out = await makeOut();
    const result = await openSandboxFile(
      { outDir: out, openPath: async () => "" },
      join(sandboxDownloadsRoot(out), "run1", "gone.txt"),
    );
    assert.deepEqual(result, { ok: false, code: "missing" });
  });

  test("根内 junction / symlink 解析到根外：outside，不调 open", async () => {
    const out = await makeOut();
    const root = sandboxDownloadsRoot(out);
    await mkdir(root, { recursive: true });
    const outsideDir = join(out, "outside-target");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "x", "utf8");
    const link = join(root, "escape");
    await symlink(outsideDir, link, process.platform === "win32" ? "junction" : "dir");
    let called = false;
    const result = await openSandboxFile(
      { outDir: out, openPath: async () => { called = true; return ""; } },
      join(link, "secret.txt"),
    );
    assert.deepEqual(result, { ok: false, code: "outside" });
    assert.equal(called, false);
  });

  test("realpath 解析结果是根外：outside（注入验证，不调 open）", async () => {
    const out = await makeOut();
    const root = sandboxDownloadsRoot(out);
    const requested = join(root, "run1", "a.txt");
    const outside = join(out, "elsewhere.txt");
    await writeFile(outside, "x", "utf8");
    let called = false;
    const result = await openSandboxFile(
      {
        outDir: out,
        realpath: async (path) => (path === requested ? outside : root),
        openPath: async () => { called = true; return ""; },
      },
      requested,
    );
    assert.deepEqual(result, { ok: false, code: "outside" });
    assert.equal(called, false);
  });

  test("realpath 失败：missing，不抛", async () => {
    const out = await makeOut();
    const result = await openSandboxFile(
      {
        outDir: out,
        realpath: async () => { throw new Error("ENOENT"); },
        openPath: async () => "",
      },
      join(sandboxDownloadsRoot(out), "run1", "a.txt"),
    );
    assert.deepEqual(result, { ok: false, code: "missing" });
  });

  test("系统打不开：open-failed，不抛", async () => {
    const out = await makeOut();
    const root = sandboxDownloadsRoot(out);
    const file = join(root, "run1", "a.txt");
    await mkdir(join(root, "run1"), { recursive: true });
    await writeFile(file, "x", "utf8");
    const result = await openSandboxFile(
      { outDir: out, openPath: async () => "no handler" },
      file,
    );
    assert.deepEqual(result, { ok: false, code: "open-failed" });
  });
});
