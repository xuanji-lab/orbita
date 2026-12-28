/**
 * 取一份产出到这台电脑（downloadOutput）：进度、取消、失败都不留半份；选的位置上原来有什么还是什么。
 * 再经真的助手（test-rig：本地 shell 扮 ssh）走一遍：列清单、取文件，互联电脑上的文件一个字节不变。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteOutput, RemoteOutputDownloadProgress } from "../../shared/remote-outputs.ts";
import type { RemoteSessionRef, RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { loadRemoteConfig } from "./config.ts";
import { downloadOutput, OutputReadError, parseChunk, parseHelperOutput, RemoteOutputsService, type OutputChunk, type RemoteOutputsSource } from "./outputs.ts";
import { POSIX_ONLY, makeTestRig, type TestRig } from "./test-rig.ts";

const REF: RemoteSessionRef = { host: "gpubox", dir: "/srv/x", sessionId: "11111111-1111-4111-8111-111111111111", mirror: { linkId: "lk-0123456789abcdef" } };
const ID = "0123456789abcdef";
const DOWNLOAD = "22222222-2222-4222-8222-222222222222";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-output-download-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 内存里的一份产出；hooks 让测试在第几块时改它、卡住它 */
function memorySource(data: Buffer, options: { mirror?: boolean; downloadable?: boolean; onRead?: (offset: number) => Promise<void> | void; mutate?: (chunk: OutputChunk, offset: number) => OutputChunk } = {}) {
  const sha = createHash("sha256").update(data).digest("hex");
  const reads: number[] = [];
  const output: RemoteOutput = { id: ID, name: "report.pdf", kind: "pdf", size: data.length, changedAt: 5, by: null, downloadable: options.downloadable ?? true };
  const source: RemoteOutputsSource = {
    list: async () => ({ ok: true, outputs: [output] }),
    read: async (_ref, _id, offset, length) => {
      reads.push(offset);
      await options.onRead?.(offset);
      const chunk: OutputChunk = { data: data.subarray(offset, offset + length), size: data.length, sha256: options.mirror === false ? null : sha, mtime: 7 };
      return options.mutate === undefined ? chunk : options.mutate(chunk, offset);
    },
  };
  return { source, reads };
}

async function names(): Promise<string[]> {
  return (await readdir(dir)).sort();
}

describe("downloadOutput", () => {
  test("分块取完写成选的名字，内容逐字节一样；进度从 0 递增到总数", async () => {
    const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    const { source } = memorySource(data);
    const progress: RemoteOutputDownloadProgress[] = [];
    const asked: string[] = [];
    const result = await downloadOutput(
      { source, chooseTarget: async (name) => (asked.push(name), join(dir, name)), onProgress: (p) => progress.push(p), signal: new AbortController().signal, chunkBytes: 300 },
      { ref: REF, outputId: ID, downloadId: DOWNLOAD },
    );
    assert.equal(result.state, "done");
    assert.deepEqual(asked, ["report.pdf"]);
    assert.equal((await readFile(join(dir, "report.pdf"))).equals(data), true);
    assert.deepEqual(await names(), ["report.pdf"]);
    assert.deepEqual(progress.map((p) => p.received), [0, 300, 600, 900, 1000]);
    assert.ok(progress.every((p) => p.total === 1000 && p.downloadId === DOWNLOAD));
  });

  test("空文件也能取（一次往返）", async () => {
    const { source, reads } = memorySource(Buffer.alloc(0));
    const result = await downloadOutput({ source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
    assert.equal(result.state, "done");
    assert.equal(reads.length, 1);
    assert.equal((await stat(join(dir, "report.pdf"))).size, 0);
  });

  test("保存框关掉 → cancelled（dismissed），一块都没取、什么都没写", async () => {
    const { source, reads } = memorySource(Buffer.from("x"));
    const result = await downloadOutput({ source, chooseTarget: async () => null, onProgress: () => undefined, signal: new AbortController().signal }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
    assert.deepEqual(result, { downloadId: DOWNLOAD, state: "cancelled", dismissed: true });
    assert.deepEqual(reads, []);
    assert.deepEqual(await names(), []);
  });

  test("取到一半取消：不等在飞的那一块，临时文件删掉；选的位置上原有的文件原样留着", async () => {
    const data = Buffer.alloc(2000, 1);
    const controller = new AbortController();
    let release: () => void = () => undefined;
    const { source } = memorySource(data, {
      onRead: (offset) => {
        if (offset === 0) return;
        controller.abort();
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    await writeFile(join(dir, "report.pdf"), "我原来的");
    const result = await downloadOutput({ source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: controller.signal, chunkBytes: 500 }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
    release();
    assert.deepEqual(result, { downloadId: DOWNLOAD, state: "cancelled", dismissed: false });
    assert.deepEqual(await names(), ["report.pdf"]);
    assert.equal(await readFile(join(dir, "report.pdf"), "utf8"), "我原来的");
  });

  test("途中互联电脑上的文件变了（大小 / 修改时刻 / 摘要）→ failed changed，不留半份", async () => {
    const data = Buffer.alloc(1000, 2);
    const cases: ((chunk: OutputChunk, offset: number) => OutputChunk)[] = [
      (chunk, offset) => (offset === 0 ? chunk : { ...chunk, size: 999 }),
      (chunk, offset) => (offset === 0 ? chunk : { ...chunk, mtime: 8 }),
      (chunk, offset) => (offset === 0 ? chunk : { ...chunk, sha256: "f".repeat(64) }),
      (chunk, offset) => (offset === 0 ? chunk : { ...chunk, data: Buffer.alloc(0) }),
    ];
    for (const mutate of cases) {
      const { source } = memorySource(data, { mutate });
      const result = await downloadOutput({ source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal, chunkBytes: 400 }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
      assert.equal(result.state === "failed" ? result.failure : result.state, "changed");
      assert.deepEqual(await names(), []);
    }
  });

  test("内容与 sha256 对不上 → failed changed，不留；在互联电脑上跑的（没有 sha256）只核大小与修改时刻", async () => {
    const data = Buffer.from("abcdef");
    const { source } = memorySource(data, { mutate: (chunk) => ({ ...chunk, data: Buffer.from("abcdeX") }) });
    const bad = await downloadOutput({ source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
    assert.equal(bad.state === "failed" ? bad.failure : bad.state, "changed");
    assert.deepEqual(await names(), []);
    const plain = memorySource(data, { mirror: false });
    const ok = await downloadOutput({ source: plain.source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
    assert.equal(ok.state, "done");
  });

  test("超过上限 / 不能取的：不弹保存框，直接 too-large；读的时候断了 → offline，不留半份；目录写不进 → write", async () => {
    let asked = 0;
    const big = memorySource(Buffer.from("x"), { downloadable: false });
    const tooLarge = await downloadOutput({ source: big.source, chooseTarget: async (name) => (asked++, join(dir, name)), onProgress: () => undefined, signal: new AbortController().signal }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
    assert.equal(tooLarge.state === "failed" ? tooLarge.failure : tooLarge.state, "too-large");
    assert.equal(asked, 0);
    const offline = memorySource(Buffer.alloc(100), {
      onRead: (offset) => {
        if (offset > 0) throw new OutputReadError("offline", "ssh: connect timed out");
      },
    });
    const dropped = await downloadOutput({ source: offline.source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal, chunkBytes: 50 }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
    assert.equal(dropped.state === "failed" ? dropped.failure : dropped.state, "offline");
    assert.deepEqual(await names(), []);
    const unwritable = await downloadOutput({ source: memorySource(Buffer.from("x")).source, chooseTarget: async (name) => join(dir, "no-such-dir", name), onProgress: () => undefined, signal: new AbortController().signal }, { ref: REF, outputId: ID, downloadId: DOWNLOAD });
    assert.equal(unwritable.state === "failed" ? unwritable.failure : unwritable.state, "write");
  });

  test("清单里没有这一份 → missing", async () => {
    const { source } = memorySource(Buffer.from("x"));
    const result = await downloadOutput({ source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal }, { ref: REF, outputId: "ffffffffffffffff", downloadId: DOWNLOAD });
    assert.equal(result.state === "failed" ? result.failure : result.state, "missing");
  });
});

describe("助手回的东西当不可信", () => {
  test("清单项：形状不对丢掉；名字去掉目录分隔；超过上限的一律不能取；在互联电脑上量的时刻按钟差换到本机", () => {
    const raw = { id: ID, name: "../a/b.pdf", kind: "pdf", size: 10, mtime: 100_000, by: null, downloadable: true };
    assert.deepEqual(parseHelperOutput(raw, 30_000), { id: ID, name: "..ab.pdf", kind: "pdf", size: 10, changedAt: 70_000, by: null, downloadable: true });
    assert.equal(parseHelperOutput({ ...raw, id: "x" }, 0), null);
    assert.equal(parseHelperOutput({ ...raw, size: -1 }, 0), null);
    assert.equal(parseHelperOutput({ ...raw, size: 21 * 1024 * 1024 }, 0)?.downloadable, false);
    assert.equal(parseHelperOutput({ ...raw, kind: null, name: "x.md" }, 0)?.kind, "doc");
  });
  test("一块：data 必须是 base64 文本、sha256 是 null 或 64 位十六进制", () => {
    assert.equal(parseChunk({ data: Buffer.from("hi").toString("base64"), size: 2, sha256: null, mtime: 1 }).data.toString(), "hi");
    assert.throws(() => parseChunk({ data: 3, size: 2, sha256: null, mtime: 1 }), OutputReadError);
    assert.throws(() => parseChunk({ data: "", size: 2, sha256: "zz", mtime: 1 }), OutputReadError);
  });
});

describe("经真的助手：在互联电脑上跑的会话写过的文件", { skip: POSIX_ONLY }, () => {
  let rig: TestRig;
  const SID = "33333333-3333-4333-8333-333333333333";
  const ME = "aa".repeat(16);

  beforeEach(async () => {
    rig = await makeTestRig();
  });
  afterEach(async () => {
    await rig.cleanup();
  });

  test("列出来、取下来与原文件一样；取完互联电脑上的文件内容与修改时刻都不变", async () => {
    const ws = join(rig.home, "srv", "game");
    await mkdir(join(ws, "out"), { recursive: true });
    const report = join(ws, "out", "report.md");
    await writeFile(report, "# 结果\nFID 19.8\n");
    const shared = join(rig.home, ".orbita-shared");
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
    await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: "ws-0123456789ab", dir: ws, name: "game", createdBy: { id: ME }, createdAt: 1 }] }));
    const projects = join(rig.home, ".claude", "projects", "-srv-game");
    await mkdir(projects, { recursive: true });
    await writeFile(
      join(projects, `${SID}.jsonl`),
      `${[
        JSON.stringify({ type: "user", cwd: ws, sessionId: SID, message: { role: "user", content: "写" } }),
        JSON.stringify({ type: "assistant", cwd: ws, sessionId: SID, message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Write", input: { file_path: report } }] } }),
      ].join("\n")}\n`,
    );
    const before = await stat(report);
    const configPath = join(rig.root, "remote.json");
    await writeFile(configPath, JSON.stringify({ hosts: [{ id: "gpubox", name: "gpubox", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
    const snapshot: RemoteSnapshot = {
      workspaces: [
        {
          id: "ws-0123456789ab",
          host: "gpubox",
          dir: ws,
          name: "game",
          me: ME,
          connection: { status: "online", syncedAt: 1 },
          sessions: [{ host: "gpubox", dir: ws, id: SID, title: "写报告", author: { id: ME, name: "Alex Lin" }, state: "idle", lastActiveAt: 1 }],
          notes: { open: [], done: [], doneTotal: 0 },
        },
      ],
    } as unknown as RemoteSnapshot;
    const service = new RemoteOutputsService({ exec: rig.exec, loadConfig: () => loadRemoteConfig(configPath), getSnapshot: () => snapshot });
    const ref: RemoteSessionRef = { host: "gpubox", dir: ws, sessionId: SID };
    const listed = await service.list(ref);
    assert.equal(listed.ok, true, listed.ok ? "" : listed.detail);
    const output = listed.ok ? listed.outputs[0] : undefined;
    assert.equal(output?.name, "report.md");
    assert.equal(output?.kind, "doc");
    const target = join(dir, "report.md");
    const result = await downloadOutput(
      { source: service, chooseTarget: async () => target, onProgress: () => undefined, signal: new AbortController().signal },
      { ref, outputId: output?.id ?? "", downloadId: DOWNLOAD },
    );
    assert.equal(result.state, "done", JSON.stringify(result));
    assert.equal(await readFile(target, "utf8"), "# 结果\nFID 19.8\n");
    const after = await stat(report);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(await readFile(report, "utf8"), "# 结果\nFID 19.8\n");
    // 快照里没有的会话不去问助手
    const calls = rig.calls();
    const unknown = await service.list({ ...ref, sessionId: "44444444-4444-4444-8444-444444444444" });
    assert.equal(unknown.ok ? "ok" : unknown.failure, "missing");
    assert.equal(rig.calls(), calls);
  });
});
