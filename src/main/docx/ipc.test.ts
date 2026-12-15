/**
 * `docx:watch` / `docx:unwatch` 的监听身份（P0-2）。
 *
 * watch 时主进程拿到的是 realpath，unwatch 时文件可能已经被外部删掉：realpath 解析不出来，
 * 旧实现回退到 `req.dir`，而它在 Windows 上与 realpath 的分隔符可能不同形，key 对不上，
 * watcher 就漏在表里（之后文件被重建还会继续报事件）。现在身份是「窗口 id + watchId」，
 * unwatch 不碰文件系统。
 *
 * ipc.ts 静态引 electron，node --test 里换成替身（consent-ipc.test.ts 同款做法）。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DocxChangedEvent } from "../../shared/docx.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
      on: () => undefined,
    },
    ipcRenderer: {
      invoke: async () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
    },
    shell: {},
    app: {},
    utilityProcess: {},
    BrowserWindow: {},
    dialog: {},
  },
});

const { ipcChannels } = await import("../../shared/agent-ipc.ts");
const { registerDocxIpc } = await import("./ipc.ts");
const { DocxWatchers } = await import("./watch.ts");
const { sha256Hex } = await import("./read.ts");

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

let dir = "";
/** 每个用例建的监听实例：afterEach 全部收掉，不给已结束的用例留 20 ms 的轮询 */
const alive: Array<InstanceType<typeof DocxWatchers>> = [];

beforeEach(async () => {
  handlers.clear();
  dir = await mkdtemp(join(tmpdir(), "orbita-docx-ipc-"));
});
afterEach(async () => {
  for (const watchers of alive) watchers.unwatchPrefix("");
  alive.length = 0;
  await rm(dir, { recursive: true, force: true });
});

interface Sent {
  channel: string;
  payload: DocxChangedEvent;
}

/** 一个最小 sender：记下 send，并保留 destroyed 监听器给「窗口关了」那条用例 */
function senderOf(id: number, sent: Sent[]): {
  id: number;
  send: (channel: string, payload: unknown) => void;
  isDestroyed: () => boolean;
  once: (event: string, listener: () => void) => void;
  destroyed: Array<() => void>;
} {
  const destroyed: Array<() => void> = [];
  return {
    id,
    send: (channel, payload) => void sent.push({ channel, payload: payload as DocxChangedEvent }),
    isDestroyed: () => false,
    once: (event, listener) => {
      if (event === "destroyed") destroyed.push(listener);
    },
    destroyed,
  };
}

/** 最小 workspace store：只有 resolveFileRoots 在 `sessionId / workspaceId 都是 null` 时用到的那几个 */
function register(watchers: InstanceType<typeof DocxWatchers>): void {
  alive.push(watchers);
  const workspaces = {
    defaultPath: () => dir,
    attachedDirsOf: async () => [],
    list: async () => [],
  };
  registerDocxIpc(workspaces as never, {} as never, join(dir, "backups"), watchers);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for docx watch event");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("docx watch / unwatch 的监听身份", () => {
  test("文件被删后 unwatch 仍收得掉：按窗口 + watchId，不解析路径", async () => {
    const sent: Sent[] = [];
    const sender = senderOf(7, sent);
    const watchers = new DocxWatchers({ pollMs: 20, debounceMs: 5, fsWatch: false });
    register(watchers);
    const file = join(dir, "paper.docx");
    await writeFile(file, bytesOf("v1"));

    const watch = handlers.get(ipcChannels.docxWatch);
    assert.ok(watch !== undefined);
    await watch(
      { sender },
      { sessionId: null, workspaceId: null, root: dir, dir: file, expectedHash: sha256Hex(bytesOf("v1")), watchId: "w1" },
    );
    assert.equal(watchers.size, 1);

    await unlink(file);
    await waitFor(() => sent.some((entry) => entry.payload.kind === "missing"));

    // 旧实现这里要 realpath(req.dir)：文件没了只剩目录，回退出来的 key 与 watch 时的
    // realpath 不同形（Windows 分隔符），条目漏在表里。现在只按 watchId 对号。
    const unwatch = handlers.get(ipcChannels.docxUnwatch);
    assert.ok(unwatch !== undefined);
    await unwatch({ sender }, { watchId: "w1" });
    assert.equal(watchers.size, 0);

    // 文件再被写回来也不会再报（监听真的没了，不是只从界面隐藏）
    const before = sent.length;
    await writeFile(file, bytesOf("v2 recreated"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(sent.length, before);
  });

  test("旧的 watchId 收不掉新的 mount（重开文档时两条 IPC 并发）", async () => {
    const sent: Sent[] = [];
    const sender = senderOf(7, sent);
    const watchers = new DocxWatchers({ pollMs: 20, debounceMs: 5, fsWatch: false });
    register(watchers);
    const file = join(dir, "paper.docx");
    await writeFile(file, bytesOf("v1"));

    const watch = handlers.get(ipcChannels.docxWatch);
    const unwatch = handlers.get(ipcChannels.docxUnwatch);
    assert.ok(watch !== undefined && unwatch !== undefined);
    const base = { sessionId: null, workspaceId: null, root: dir, dir: file, expectedHash: sha256Hex(bytesOf("v1")) };
    await watch({ sender }, { ...base, watchId: "old-mount" });
    await watch({ sender }, { ...base, watchId: "new-mount" });
    await unwatch({ sender }, { watchId: "old-mount" });
    // 新 mount 还在：外部改动照样报
    assert.equal(watchers.size, 1);
    await writeFile(file, bytesOf("v2 external"));
    await waitFor(() => sent.some((entry) => entry.payload.hash === sha256Hex(bytesOf("v2 external"))));
  });

  test("窗口销毁按前缀收掉这个窗口的监听，别的窗口不受影响", async () => {
    const mine: Sent[] = [];
    const other: Sent[] = [];
    const sender7 = senderOf(7, mine);
    const sender8 = senderOf(8, other);
    const watchers = new DocxWatchers({ pollMs: 20, debounceMs: 5, fsWatch: false });
    register(watchers);
    const fileA = join(dir, "a.docx");
    const fileB = join(dir, "b.docx");
    await writeFile(fileA, bytesOf("a1"));
    await writeFile(fileB, bytesOf("b1"));

    const watch = handlers.get(ipcChannels.docxWatch);
    assert.ok(watch !== undefined);
    const base = { sessionId: null, workspaceId: null, root: dir };
    await watch({ sender: sender7 }, { ...base, dir: fileA, expectedHash: sha256Hex(bytesOf("a1")), watchId: "w7" });
    await watch({ sender: sender7 }, { ...base, dir: fileB, expectedHash: sha256Hex(bytesOf("b1")), watchId: "w7-b" });
    await watch({ sender: sender8 }, { ...base, dir: fileA, expectedHash: sha256Hex(bytesOf("a1")), watchId: "w8" });
    assert.equal(watchers.size, 3);

    assert.equal(sender7.destroyed.length, 1);
    sender7.destroyed[0]!();
    assert.equal(watchers.size, 1);
  });
});
