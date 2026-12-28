/**
 * 取到这台电脑：预览缓存（没变不重取、只读、超过上限不取、总量超了丢最久没看的）与下载（不留半份、变了作废、上限）。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { access, constants, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { REMOTE_FILE_DOWNLOAD_MAX_BYTES, REMOTE_FILE_PREVIEW_MAX_BYTES, type RemoteFileSource } from "../../shared/remote-files.ts";
import type { RemoteOutputsSource } from "./outputs.ts";
import { cacheFileName, downloadFile, outputReader, PreviewCache, previewKey, removeTree, treeReader, type RemoteFileReader, type RemoteFileState } from "./tree-files.ts";
import { FileReadError, type RemoteTreeSource } from "./tree.ts";

const DOWNLOAD = "22222222-2222-4222-8222-222222222222";
const place = { host: "gpubox", dir: "/srv/gen", root: "/srv/gen", path: "/srv/gen/notes/a.md" };
const treeFile: RemoteFileSource = { kind: "tree", ...place };

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-tree-files-"));
});
afterEach(async () => {
  await removeTree(dir);
});

/** 内存里一份文件；facts / read 各数次数，hooks 能在第几块时改它 */
function memoryReader(initial: Buffer, options: { name?: string; size?: number; onRead?: (offset: number) => Promise<void> | void; sigAt?: (offset: number) => string } = {}) {
  let data = initial;
  let pending: Buffer | null = null;
  let version = 1;
  const counts = { facts: 0, reads: 0 };
  const reader: RemoteFileReader = {
    facts: async (): Promise<RemoteFileState> => {
      counts.facts += 1;
      return { name: options.name ?? "a.md", size: options.size ?? data.length, modifiedAt: 1000 * version, sig: `v${String(version)}` };
    },
    read: async (offset, length) => {
      counts.reads += 1;
      await options.onRead?.(offset);
      const out = { data: data.subarray(offset, offset + length), sig: options.sigAt?.(offset) ?? `v${String(version)}` };
      if (pending !== null) {
        data = pending;
        pending = null;
      }
      return out;
    },
    sha256: () => null,
  };
  return {
    reader,
    counts,
    /** 第一块读完后文件换成 next，签名不变（只看签名的话察觉不到） */
    changeAfterFirstRead: (next: Buffer) => {
      pending = next;
    },
    change: (next: Buffer) => {
      data = next;
      version += 1;
    },
  };
}

describe("PreviewCache", () => {
  test("取进只读的副本：内容一样、文件与目录都写不进去、修改时刻是互联电脑上的那个", async () => {
    const cache = new PreviewCache({ dir: join(dir, "cache") });
    const mem = memoryReader(Buffer.from("# hello\n"));
    const result = await cache.preview(treeFile, mem.reader, null);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.root, join(dir, "cache", "view"));
    assert.equal(result.fetched, true);
    assert.equal((await readFile(result.local, "utf8")), "# hello\n");
    assert.equal(result.local.endsWith(`${sep}a.md`), true);
    const info = await stat(result.local);
    if (process.platform !== "win32") assert.equal(info.mode & 0o222, 0);
    assert.equal(Math.round(info.mtimeMs), 1000);
    // 只读位是第二道：Windows 上目录只读位挡不住新建，那里由面板写通道拒（files/read-only-root.test.ts）
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      await assert.rejects(writeFile(result.local, "x"));
      await assert.rejects(access(join(result.local, ".."), constants.W_OK));
      await assert.rejects(writeFile(join(result.root, "new.md"), "x"));
      await assert.rejects(access(result.root, constants.W_OK));
    }
  });

  test("known 与缓存里那份一样：一次都不问互联电脑；不一样但签名没变：问一次、不重取；变了：重取", async () => {
    const cache = new PreviewCache({ dir: join(dir, "cache") });
    const mem = memoryReader(Buffer.from("one"));
    const first = await cache.preview(treeFile, mem.reader, null);
    assert.equal(first.ok && first.fetched, true);
    assert.deepEqual(mem.counts, { facts: 1, reads: 1 });
    const same = await cache.preview(treeFile, mem.reader, { size: 3, modifiedAt: 1000 });
    assert.equal(same.ok && same.fetched, false);
    assert.deepEqual(mem.counts, { facts: 1, reads: 1 });
    const unknown = await cache.preview(treeFile, mem.reader, null);
    assert.equal(unknown.ok && unknown.fetched, false);
    assert.deepEqual(mem.counts, { facts: 2, reads: 1 });
    mem.change(Buffer.from("two!"));
    const changed = await cache.preview(treeFile, mem.reader, { size: 4, modifiedAt: 2000 });
    assert.equal(changed.ok && changed.fetched, true);
    assert.equal(changed.ok && (await readFile(changed.local, "utf8")), "two!");
  });

  test("超过预览上限的不取，回 too-large", async () => {
    const cache = new PreviewCache({ dir: join(dir, "cache") });
    const mem = memoryReader(Buffer.from("x"), { size: REMOTE_FILE_PREVIEW_MAX_BYTES + 1 });
    const result = await cache.preview(treeFile, mem.reader, null);
    assert.equal(result.ok === false && result.failure, "too-large");
    assert.equal(mem.counts.reads, 0);
    const edge = memoryReader(Buffer.alloc(16), { size: REMOTE_FILE_PREVIEW_MAX_BYTES });
    const edgeResult = await cache.preview(treeFile, { ...edge.reader, read: async () => ({ data: Buffer.alloc(0), sig: "v1" }) }, null);
    assert.notEqual(edgeResult.ok === false && edgeResult.failure, "too-large", "正好等于上限的照取");
  });

  test("取的途中变了 → changed，缓存目录里不留半份", async () => {
    const cache = new PreviewCache({ dir: join(dir, "cache") });
    const big = Buffer.alloc(5 * 1024 * 1024, 1);
    const mem = memoryReader(big, { sigAt: (offset) => (offset === 0 ? "v1" : "v2") });
    const result = await cache.preview(treeFile, mem.reader, null);
    assert.equal(result.ok === false && result.failure, "changed");
    assert.deepEqual(await readdir(join(dir, "cache", "view")), []);
    assert.deepEqual(await readdir(join(dir, "cache", "stage")), []);
  });

  test("取的途中变长、变短（签名没变）→ changed，缓存里不留那份", async () => {
    const mib = 1024 * 1024;
    for (const next of [Buffer.alloc(5 * mib + 500, 1), Buffer.alloc(3 * mib, 1)]) {
      const cache = new PreviewCache({ dir: join(dir, "cache") });
      const mem = memoryReader(Buffer.alloc(5 * mib, 1));
      mem.changeAfterFirstRead(next);
      const result = await cache.preview(treeFile, mem.reader, null);
      assert.equal(result.ok === false && result.failure, "changed", `${String(next.length)} 字节`);
      assert.deepEqual(await readdir(join(dir, "cache", "view")), []);
      assert.deepEqual(await readdir(join(dir, "cache", "stage")), []);
      await removeTree(join(dir, "cache"));
    }
  });

  test("文件不在了 → missing；启动后第一次用把上一次运行留下的清掉", async () => {
    const cacheDir = join(dir, "cache");
    await writeFile(join(dir, "marker"), "");
    const leftover = new PreviewCache({ dir: cacheDir });
    await leftover.preview(treeFile, memoryReader(Buffer.from("old")).reader, null);
    const fresh = new PreviewCache({ dir: cacheDir });
    const gone: RemoteFileReader = {
      facts: async () => {
        throw new FileReadError("missing", "file is gone");
      },
      read: async () => ({ data: Buffer.alloc(0), sig: "" }),
      sha256: () => null,
    };
    const result = await fresh.preview(treeFile, gone, null);
    assert.equal(result.ok === false && result.failure, "missing");
    assert.deepEqual(await readdir(join(cacheDir, "view")), []);
  });

  test("总量超过上限：丢最久没看的那份", async () => {
    let clock = 0;
    const cache = new PreviewCache({ dir: join(dir, "cache"), maxTotalBytes: 10, now: () => (clock += 1) });
    const a: RemoteFileSource = { kind: "tree", ...place, path: "/srv/gen/a.txt" };
    const b: RemoteFileSource = { kind: "tree", ...place, path: "/srv/gen/b.txt" };
    const first = await cache.preview(a, memoryReader(Buffer.alloc(6, 1), { name: "a.txt" }).reader, null);
    await cache.preview(b, memoryReader(Buffer.alloc(6, 2), { name: "b.txt" }).reader, null);
    assert.equal(first.ok, true);
    await assert.rejects(stat(first.ok ? first.local : ""));
    assert.deepEqual((await readdir(join(dir, "cache", "view"))).sort(), [previewKey(b)]);
  });
});

describe("cacheFileName", () => {
  test("去掉分隔符与控制字符，太长的截短但留后缀", () => {
    assert.equal(cacheFileName("a/b\nc.md"), "a_b_c.md");
    assert.equal(cacheFileName(".."), "file");
    const long = cacheFileName(`${"x".repeat(300)}.xlsx`);
    assert.equal(long.length, 120);
    assert.equal(long.endsWith(".xlsx"), true);
  });
});

describe("downloadFile", () => {
  test("分块取完写成选的名字；进度递增到总数；目录里只剩那一份", async () => {
    const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    const mem = memoryReader(data, { name: "run.bin" });
    const progress: number[] = [];
    const result = await downloadFile(
      { reader: mem.reader, chooseTarget: async (name) => join(dir, name), onProgress: (p) => progress.push(p.received), signal: new AbortController().signal, chunkBytes: 300 },
      DOWNLOAD,
    );
    assert.equal(result.state, "done");
    assert.equal((await readFile(join(dir, "run.bin"))).equals(data), true);
    assert.deepEqual(progress, [0, 300, 600, 900, 1000]);
    assert.deepEqual(await readdir(dir), ["run.bin"]);
  });

  test("途中失败：不留半份，选的位置上原来那份原样", async () => {
    await writeFile(join(dir, "run.bin"), "keep me");
    const mem = memoryReader(Buffer.alloc(1000, 3), {
      name: "run.bin",
      onRead: (offset) => {
        if (offset >= 300) throw new FileReadError("offline", "ssh dropped");
      },
    });
    const result = await downloadFile({ reader: mem.reader, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal, chunkBytes: 300 }, DOWNLOAD);
    assert.equal(result.state === "failed" && result.failure, "offline");
    assert.deepEqual(await readdir(dir), ["run.bin"]);
    assert.equal(await readFile(join(dir, "run.bin"), "utf8"), "keep me");
  });

  test("途中变了 → changed；取消 → cancelled，都不留半份", async () => {
    const changing = memoryReader(Buffer.alloc(1000, 3), { sigAt: (offset) => (offset === 0 ? "v1" : "v2") });
    const changed = await downloadFile({ reader: changing.reader, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal, chunkBytes: 300 }, DOWNLOAD);
    assert.equal(changed.state === "failed" && changed.failure, "changed");
    const controller = new AbortController();
    const slow = memoryReader(Buffer.alloc(1000, 3), {
      onRead: async (offset) => {
        if (offset >= 300) {
          controller.abort();
          await new Promise(() => undefined);
        }
      },
    });
    const cancelled = await downloadFile({ reader: slow.reader, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: controller.signal, chunkBytes: 300 }, DOWNLOAD);
    assert.deepEqual(cancelled, { downloadId: DOWNLOAD, state: "cancelled", dismissed: false });
    assert.deepEqual(await readdir(dir), []);
  });

  test("途中变长、变短（签名没变）→ changed，选的名字上什么都没有", async () => {
    for (const next of [Buffer.alloc(1500, 3), Buffer.alloc(500, 3)]) {
      const mem = memoryReader(Buffer.alloc(1000, 3), { name: "run.bin" });
      mem.changeAfterFirstRead(next);
      const result = await downloadFile({ reader: mem.reader, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal, chunkBytes: 300 }, DOWNLOAD);
      assert.equal(result.state === "failed" && result.failure, "changed", `${String(next.length)} 字节`);
      assert.deepEqual(await readdir(dir), []);
    }
  });

  test("正好是块的整数倍：最后多问一次确认到头了", async () => {
    const mem = memoryReader(Buffer.alloc(900, 3), { name: "run.bin" });
    const result = await downloadFile({ reader: mem.reader, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal, chunkBytes: 300 }, DOWNLOAD);
    assert.equal(result.state, "done");
    assert.equal((await readFile(join(dir, "run.bin"))).length, 900);
  });

  test("超过下载上限不问存哪；保存框关掉什么都不写", async () => {
    let asked = 0;
    const huge = memoryReader(Buffer.alloc(1), { size: REMOTE_FILE_DOWNLOAD_MAX_BYTES + 1 });
    const result = await downloadFile({ reader: huge.reader, chooseTarget: async () => ((asked += 1), join(dir, "x")), onProgress: () => undefined, signal: new AbortController().signal }, DOWNLOAD);
    assert.equal(result.state === "failed" && result.failure, "too-large");
    assert.equal(asked, 0);
    const dismissed = await downloadFile({ reader: memoryReader(Buffer.from("x")).reader, chooseTarget: async () => null, onProgress: () => undefined, signal: new AbortController().signal }, DOWNLOAD);
    assert.deepEqual(dismissed, { downloadId: DOWNLOAD, state: "cancelled", dismissed: true });
    assert.deepEqual(await readdir(dir), []);
  });
});

describe("读法", () => {
  test("树上的：先问大小与时刻（length 0），钟差换到本机", async () => {
    const calls: [number, number][] = [];
    const source: RemoteTreeSource = {
      list: async () => ({ ok: true, entries: [], offset: 0, total: 0, truncated: false }),
      read: async (_place, offset, length) => {
        calls.push([offset, length]);
        return { data: Buffer.from("abc").subarray(offset, offset + length), size: 3, mtime: 50_000, sig: "s", now: 60_000 };
      },
    };
    const reader = treeReader(source, place, () => 40_000);
    const facts = await reader.facts();
    assert.deepEqual(facts, { name: "a.md", size: 3, modifiedAt: 30_000, sig: "s" });
    assert.deepEqual(calls, [[0, 0]]);
  });

  test("会话写过的：按清单找，取完核整份 sha256", async () => {
    const data = Buffer.from("report");
    const source: RemoteOutputsSource = {
      list: async () => ({ ok: true, outputs: [{ id: "0123456789abcdef", name: "r.md", kind: "doc", size: data.length, changedAt: 7, by: null, downloadable: true }] }),
      read: async (_ref, _id, offset, length) => ({ data: data.subarray(offset, offset + length), size: data.length, sha256: "0".repeat(64), mtime: 7 }),
    };
    const file = { kind: "output" as const, ref: { host: "gpubox", dir: "/srv/gen", sessionId: "11111111-1111-4111-8111-111111111111" }, outputId: "0123456789abcdef" };
    const cache = new PreviewCache({ dir: join(dir, "cache") });
    const result = await cache.preview(file, outputReader(source, file), null);
    assert.equal(result.ok === false && result.failure, "changed", "sha256 对不上就不留");
  });
});
