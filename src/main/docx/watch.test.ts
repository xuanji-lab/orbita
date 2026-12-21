/**
 * docx 盘上监听：外部覆盖、mtime/size 不变的替换、自己保存的回声、删除 / 恢复、去重。
 *
 * 「自己保存的回声」与「mtime/size 不变」两条都用 `fsWatch: false` 跑——它们要证明的
 * 是**轮询 + 内容 hash** 那条兜底本身成立，而不是碰巧被某次 fs 事件救了。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DocxChangedEvent } from "../../shared/docx.ts";
import { sha256Hex } from "./read.ts";
import { DocxWatchers } from "./watch.ts";

const POLL_MS = 20;
const DEBOUNCE_MS = 5;

let dir = "";
let path = "";

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const hashOf = (text: string): string => sha256Hex(bytesOf(text));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-docx-watch-"));
  path = join(dir, "paper.docx");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for watcher event");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("DocxWatchers", () => {
  /**
   * 写的期间读到的半截内容不能当结论（验收 harness 里 writeFile 故意非原子：20 MB 写一半
   * 时读到的那份 hash 既不是旧版也不是新版，挂上界面就是永远不消的假冲突）。
   * 读后两次 stat 不一样 → 整份作废；下一轮读稳定的那一份再报。
   */
  test("读的期间文件还在变：半截快照不报，稳定后再报", async () => {
    await writeFile(path, "v1");
    const events: DocxChangedEvent[] = [];
    const gate: Array<() => void> = [];
    let slow = true;
    const readBytes = async (p: string): Promise<Buffer> => {
      const bytes = await readFile(p);
      if (slow) await new Promise<void>((resolve) => gate.push(resolve));
      return bytes;
    };
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS, fsWatch: false, readBytes });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      await waitFor(() => gate.length > 0);
      // 读的是 v1 的字节，读完之前磁盘已经换成更长的一份
      const settled = "v2 written while reading (longer)";
      await writeFile(path, settled);
      slow = false;
      for (const release of gate) release();
      gate.length = 0;
      await waitFor(() => events.some((event) => event.hash === hashOf(settled)));
      // 没有任何事件带着半截 / 旧内容的 hash
      assert.deepEqual(
        events.filter((event) => event.hash !== hashOf(settled)),
        [],
      );
    } finally {
      watchers.unwatch("k");
    }
  });

  test("外部覆盖：报 changed + 新 hash + 打不开的原因", async () => {
    await writeFile(path, bytesOf("v1"));
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      await writeFile(path, bytesOf("v2 external"));
      await waitFor(() => events.some((event) => event.hash === hashOf("v2 external")));
      const reported = events.find((event) => event.hash === hashOf("v2 external"));
      assert.equal(reported?.kind, "changed");
      assert.equal(reported?.invalid, "not-docx");
    } finally {
      watchers.unwatch("k");
    }
  });

  test("mtime 与 size 都不变的内容替换：仍靠 hash 报出来", async () => {
    const original = "AAAAAAA1";
    const fixed = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    await writeFile(path, original);
    await utimes(path, fixed, fixed);
    const before = await stat(path);
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS, fsWatch: false });
    try {
      await watchers.watch("k", path, hashOf(original), (event) => events.push(event), "w1");
      // 同长度替换，再把 mtime / atime 还原成写之前：stat 指纹完全没变
      await writeFile(path, "AAAAAAA2");
      await utimes(path, fixed, fixed);
      const after = await stat(path);
      assert.equal(after.size, before.size);
      assert.equal(after.mtimeMs, before.mtimeMs);
      await waitFor(() => events.some((event) => event.hash === hashOf("AAAAAAA2")));
    } finally {
      watchers.unwatch("k");
    }
  });

  test("自己保存是回声：acknowledge 之后不报外部改动", async () => {
    await writeFile(path, "v1");
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS, fsWatch: false });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      await writeFile(path, "v2 own save");
      watchers.acknowledge(path, hashOf("v2 own save"));
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
      assert.equal(events.length, 0);
    } finally {
      watchers.unwatch("k");
    }
  });

  /**
   * P0-3 回归（验收 harness：20 MB / 40 ms，30/30 次自己保存后留下 ownEcho 清不掉的假冲突）。
   *
   * 读一 20 MB 文件要几十毫秒，这期间保存通道已经 `acknowledge` 了；旧实现拿「ack 之前读到的
   * 旧内容」去比「ack 之后的新基线」，于是把自己的旧一版报成外部改动。这里用可控的慢读把
   * 同一个窗口拉长到任意长：一轮已经开读、内容还是 v1，此时写 v2 并 acknowledge，再放行。
   */
  test("读旧文件期间 acknowledge：旧 snapshot 作废，不报假冲突", async () => {
    await writeFile(path, "v1");
    const events: DocxChangedEvent[] = [];
    let gate: Array<() => void> = [];
    let slow = true;
    let reads = 0;
    const readBytes = async (p: string): Promise<Buffer> => {
      reads += 1;
      const bytes = await readFile(p);
      if (slow) await new Promise<void>((resolve) => gate.push(resolve));
      return bytes;
    };
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS, fsWatch: false, readBytes });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      await waitFor(() => reads > 0);
      // 真实顺序：写盘 → acknowledge（都在回执之前）。此时那一轮还卡在读里
      await writeFile(path, "v2 own save");
      watchers.acknowledge(path, hashOf("v2 own save"));
      slow = false;
      for (const release of gate) release();
      gate = [];
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 8));
      assert.deepEqual(events, []);
    } finally {
      watchers.unwatch("k");
    }
  });

  /**
   * P1：外部换成 60 MB 文件时，旧实现每 1.5 s 把整份读进内存（RSS 锯齿）。
   * 现在先 stat：超过上限就不调读取，只报「太大」——不是 corrupt / not-docx（一个字节都没看）。
   */
  test("超过上限只报太大，一个字节都不读，也不重复报", async () => {
    const big = Buffer.alloc(4096, 0x41);
    await writeFile(path, big);
    let reads = 0;
    const readBytes = async (p: string): Promise<Buffer> => {
      reads += 1;
      return readFile(p);
    };
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({
      pollMs: POLL_MS,
      debounceMs: DEBOUNCE_MS,
      fsWatch: false,
      maxBytes: 1024,
      readBytes,
    });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      await waitFor(() => events.length > 0);
      const reported = events[0];
      assert.ok(reported !== undefined);
      assert.equal(reported.kind, "changed");
      assert.equal(reported.tooLarge, big.byteLength);
      assert.equal(reported.hash, null);
      assert.equal(reported.invalid, null);
      // 多轮轮询：同一份超大内容只报一次，且始终没读字节
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 6));
      assert.equal(events.length, 1);
      assert.equal(reads, 0);

      // 变回小文件：重新按 hash 比，基线在「太大」期间已置空，所以这一版要报出来
      await writeFile(path, "small again");
      await waitFor(() => events.some((event) => event.hash === hashOf("small again")));
    } finally {
      watchers.unwatch("k");
    }
  });

  /**
   * P0-5：外部把文件真的截成 0 字节时必须提示。旧实现把 0 字节永远当 unstable，
   * 13 秒都没有一句提示，保存又只撞 hash。现在短延迟复检一次，两次都是 0 字节就按
   * 「打不开的包」报 changed（没读字节就没有其他解释）。
   */
  test("外部把文件截成 0 字节：复检后报 changed + invalid，2 秒内", async () => {
    await writeFile(path, "v1");
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({
      pollMs: POLL_MS,
      debounceMs: DEBOUNCE_MS,
      fsWatch: false,
      zeroByteRecheckMs: 100,
    });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      const started = Date.now();
      await writeFile(path, "");
      await waitFor(() => events.some((event) => event.kind === "changed" && event.size === 0));
      const reported = events.find((event) => event.kind === "changed" && event.size === 0);
      assert.ok(reported !== undefined);
      assert.equal(reported.hash, sha256Hex(new Uint8Array()));
      assert.equal(reported.invalid, "not-docx");
      assert.equal(reported.tooLarge, null);
      assert.ok(Date.now() - started < 2000, `报得太晚：${Date.now() - started} ms`);
    } finally {
      watchers.unwatch("k");
    }
  });

  /**
   * 同一件事的另一面：Word / 同步盘 truncate → 写 的中间态会短暂读出 0 字节。
   * 复检读到完整内容就报那一份，绝不能把空文件的 hash 报成外部改动（假冲突）。
   */
  test("写入中途的 0 字节不误报：复检到完整内容才报", async () => {
    await writeFile(path, "v1");
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({
      pollMs: POLL_MS,
      debounceMs: DEBOUNCE_MS,
      fsWatch: false,
      zeroByteRecheckMs: 150,
    });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      const settled = "v2 written after a short truncate";
      await writeFile(path, "");
      await new Promise((resolve) => setTimeout(resolve, 60));
      await writeFile(path, settled);
      await waitFor(() => events.some((event) => event.hash === hashOf(settled)));
      assert.deepEqual(
        events.filter((event) => event.size === 0 || event.hash === sha256Hex(new Uint8Array())),
        [],
      );
    } finally {
      watchers.unwatch("k");
    }
  });

  /**
   * P0-5 的一半：外部换成 60 MB 后又换回**与打开时完全相同**的内容。「太大」期间基线
   * 已置空，所以这一版必须再报一次（hash == 打开时那份）——renderer 靠它收掉「太大」
   * 提示并解阻塞（见 docx-external.ts 的 restored）。
   */
  test("太大之后换回完全相同的内容：仍报一次（hash == 打开时那份）", async () => {
    const original = "v1 original bytes";
    const big = Buffer.alloc(2048, 0x41);
    await writeFile(path, original);
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS, fsWatch: false, maxBytes: 1024 });
    try {
      await watchers.watch("k", path, hashOf(original), (event) => events.push(event), "w1");
      await writeFile(path, big);
      await waitFor(() => events.some((event) => event.tooLarge !== null));
      // 换回一模一样的内容：watcher 的基线在「太大」期间是 null，所以这一版必报
      await writeFile(path, original);
      await waitFor(() => events.some((event) => event.hash === hashOf(original)));
      const restored = events.find((event) => event.hash === hashOf(original));
      assert.ok(restored !== undefined);
      // 这一条只看「又报了一次、且不再挂着太大」（invalid 的判定是另一条）
      assert.equal(restored.tooLarge, null);
    } finally {
      watchers.unwatch("k");
    }
  });

  test("别的窗口的基线不被回填：它仍会收到这次「外部改动」", async () => {
    await writeFile(path, "v1");
    const mine: DocxChangedEvent[] = [];
    const other: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS, fsWatch: false });
    try {
      await watchers.watch("1:paper", path, hashOf("v1"), (event) => mine.push(event), "w1");
      await watchers.watch("2:paper", path, hashOf("v1"), (event) => other.push(event), "w2");
      await writeFile(path, "v2 saved by window 1");
      watchers.acknowledge(path, hashOf("v2 saved by window 1"), 1);
      await waitFor(() => other.length === 1);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
      assert.equal(mine.length, 0);
    } finally {
      watchers.unwatch("1:paper");
      watchers.unwatch("2:paper");
    }
  });

  test("同一份新内容只报一次（重复事件去重）", async () => {
    await writeFile(path, "v1");
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      await writeFile(path, "v2");
      await waitFor(() => events.length === 1);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
      assert.equal(events.length, 1);
    } finally {
      watchers.unwatch("k");
    }
  });

  test("外部删除报 missing；文件恢复后再报 changed", async () => {
    await writeFile(path, "v1");
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
      await unlink(path);
      await waitFor(() => events.some((event) => event.kind === "missing"));
      await writeFile(path, "back again");
      await waitFor(() => events.some((event) => event.kind === "changed"));
      assert.equal(events.filter((event) => event.kind === "missing").length, 1);
    } finally {
      watchers.unwatch("k");
    }
  });

  test("旧的 unwatch 不拆新的监听（重开文档时两条 IPC 并发）", async () => {
    await writeFile(path, "v1");
    const old: DocxChangedEvent[] = [];
    const fresh: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS, fsWatch: false });
    try {
      await watchers.watch("k", path, hashOf("v1"), (event) => old.push(event), "old-mount");
      // 重开同一份文档：新 mount 先 watch，旧 mount 的 unwatch 晚到
      await watchers.watch("k", path, hashOf("v1"), (event) => fresh.push(event), "new-mount");
      watchers.unwatch("k", "old-mount");
      await writeFile(path, "v2 after reopen");
      await waitFor(() => fresh.length === 1);
      assert.deepEqual(old, []);
      // 新 mount 自己的 unwatch 仍然有效
      watchers.unwatch("k", "new-mount");
      await writeFile(path, "v3 after unwatch");
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
      assert.equal(fresh.length, 1);
    } finally {
      watchers.unwatch("k");
    }
  });

  test("unwatch 之后不再报（切文件 / 关面板）", async () => {
    await writeFile(path, "v1");
    const events: DocxChangedEvent[] = [];
    const watchers = new DocxWatchers({ pollMs: POLL_MS, debounceMs: DEBOUNCE_MS });
    await watchers.watch("k", path, hashOf("v1"), (event) => events.push(event), "w1");
    watchers.unwatch("k");
    await writeFile(path, "v2");
    await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
    assert.equal(events.length, 0);
  });
});
