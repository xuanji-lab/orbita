import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTE_ANCHOR_CONTEXT_MAX, NOTE_ANCHOR_TEXT_MAX, NOTE_TEXT_MAX, type NoteAnchor, type RemoteNoteUpdateArgs } from "../../shared/remote-notes.ts";
import type { RemoteSnapshot, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { RemoteConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { NotesSeenStore, parseHelperNotes, parseParkedNotes, RemoteNotesService, seenKey, withSeen, workspaceNotes } from "./notes.ts";
import { RemoteService } from "./service.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { NO_PERMISSION_BITS } from "../../shared/test-env.test-util.ts";

const ME = testPersonId("a");
const SAM = testPersonId("b");
const JORDAN = testPersonId("c");
const NOBODY = testPersonId("d");
const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";

interface ListedNote {
  id: string;
  ws: string;
  from: string;
  to: string;
  text: string;
  about: string | null;
  state: string;
  doneBy: string | null;
  anchor?: NoteAnchor;
}
interface ListData {
  people: { id: string; name: string }[];
  notes: { sig: string; unchanged?: true; items?: ListedNote[]; truncated?: boolean };
}

async function prepare(rig: TestRig): Promise<string> {
  await nameOnRig(rig, ME, "Alex");
  await nameOnRig(rig, SAM, "Sam");
  await nameOnRig(rig, JORDAN, "Jordan");
  const dir = join(rig.home, "proj");
  await mkdir(dir, { recursive: true });
  const entry = await addRemoteWorkspace(rig.exec, "local", { dir, name: "测试工作区", identityId: ME });
  return entry.id;
}

async function helper<T>(rig: TestRig, cmd: string, args: Record<string, unknown>): Promise<T> {
  return callHelper<T>(rig.exec, "local", await ensureHelper(rig.exec, "local"), { cmd, args });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HelperCallError) return error.code;
    throw error;
  }
  return "ok";
}

async function post(rig: TestRig, from: string, ws: string, to: string, text: string, about: string | null = null): Promise<string> {
  const data = await helper<{ id: string }>(rig, "note-post", { identityId: from, workspaceId: ws, to, text, about });
  return data.id;
}

async function listNotes(rig: TestRig, notesSig?: string): Promise<ListData> {
  return helper<ListData>(rig, "list", { identityId: ME, ...(notesSig === undefined ? {} : { notesSig }) });
}

function notesFile(rig: TestRig): string {
  return join(rig.home, ".orbita-shared", "notes.jsonl");
}

async function withRig(run: (rig: TestRig, ws: string) => Promise<void>): Promise<void> {
  const rig = await makeTestRig();
  try {
    await run(rig, await prepare(rig));
  } finally {
    await rig.cleanup();
  }
}

describe("助手：发留言", { skip: POSIX_ONLY }, () => {
  test("发出去 list 就带回来：作者是调用方、正文去过首尾空白、文件与锁都是 0600；名册每次都回", async () => {
    await withRig(async (rig, ws) => {
      const id = await post(rig, ME, ws, SAM, "  消融我来跑，\n文字你来写  ", SESSION);
      assert.match(id, /^[0-9a-f]{16}$/);
      const data = await listNotes(rig);
      assert.deepEqual(
        data.people.map((p) => p.name),
        ["Alex", "Jordan", "Sam"],
      );
      const note = data.notes.items?.[0];
      assert.equal(note?.from, ME);
      assert.equal(note?.to, SAM);
      assert.equal(note?.text, "消融我来跑，\n文字你来写");
      assert.equal(note?.about, SESSION);
      assert.equal(note?.state, "open");
      assert.equal(note?.ws, ws);
      assert.equal((await stat(notesFile(rig))).mode & 0o777, 0o600);
      assert.equal((await stat(join(rig.home, ".orbita-shared", "notes.lock"))).mode & 0o777, 0o600);
    });
  });

  test("拒绝：没起名、正文越界、写给自己、收件人不在名册、工作区不在名单、about / 收件人 / 工作区形状不对", async () => {
    await withRig(async (rig, ws) => {
      const base = { identityId: ME, workspaceId: ws, to: SAM, text: "x", about: null };
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, identityId: NOBODY })), "no-identity");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, identityId: undefined })), "no-identity");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: " \n\t " })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: "﻿" })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: "x".repeat(NOTE_TEXT_MAX + 1) })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: ` ${"x".repeat(NOTE_TEXT_MAX)} ` })), "ok");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: "\u{1F600}".repeat(NOTE_TEXT_MAX) })), "ok");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: "a\r\nb" })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: "a\u0000b" })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: "a‮b" })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, text: 42 })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, to: ME })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, to: NOBODY })), "unknown-recipient");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, to: "Sam" })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, workspaceId: "ws-ffffffffffff" })), "unknown-workspace");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, workspaceId: "../ws" })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-post", { ...base, about: "../../etc" })), "invalid");
      assert.equal((await listNotes(rig)).notes.items?.length, 2);
    });
  });
});

describe("助手：标完成 / 重新打开 / 撤回", { skip: POSIX_ONLY }, () => {
  test("收件人与作者能标完成、重新打开（记下是谁）；旁人不行；写给所有人的谁都行", async () => {
    await withRig(async (rig, ws) => {
      const toSam = await post(rig, ME, ws, SAM, "给 Sam 的");
      const toAll = await post(rig, SAM, ws, "everyone", "给所有人的");
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: JORDAN, noteId: toSam, state: "done" })), "not-allowed");
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: SAM, noteId: toSam, state: "done" })), "ok");
      let items = (await listNotes(rig)).notes.items ?? [];
      assert.equal(items.find((n) => n.id === toSam)?.state, "done");
      assert.equal(items.find((n) => n.id === toSam)?.doneBy, SAM);
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: JORDAN, noteId: toSam, state: "open" })), "not-allowed");
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: ME, noteId: toSam, state: "open" })), "ok");
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: JORDAN, noteId: toAll, state: "done" })), "ok");
      items = (await listNotes(rig)).notes.items ?? [];
      assert.equal(items.find((n) => n.id === toSam)?.state, "open");
      assert.equal(items.find((n) => n.id === toSam)?.doneBy, null);
      assert.equal(items.find((n) => n.id === toAll)?.doneBy, JORDAN);
      // 已经是这个状态：幂等，不再追加一行
      const before = (await readFile(notesFile(rig), "utf8")).split("\n").length;
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: JORDAN, noteId: toAll, state: "done" })), "ok");
      assert.equal((await readFile(notesFile(rig), "utf8")).split("\n").length, before);
    });
  });

  test("撤回只有作者；撤回之后 list 不再带它，再改它是 not-found", async () => {
    await withRig(async (rig, ws) => {
      const toSam = await post(rig, ME, ws, SAM, "撤回我");
      const toAll = await post(rig, SAM, ws, "everyone", "给所有人的");
      assert.equal(await codeOf(helper(rig, "note-retract", { identityId: SAM, noteId: toSam })), "not-allowed");
      assert.equal(await codeOf(helper(rig, "note-retract", { identityId: ME, noteId: toAll })), "not-allowed");
      assert.equal(await codeOf(helper(rig, "note-retract", { identityId: ME, noteId: toSam })), "ok");
      const items = (await listNotes(rig)).notes.items ?? [];
      assert.deepEqual(
        items.map((n) => n.id),
        [toAll],
      );
      assert.equal(await codeOf(helper(rig, "note-retract", { identityId: ME, noteId: toSam })), "not-found");
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: SAM, noteId: toSam, state: "done" })), "not-found");
    });
  });

  test("拒绝：没起名、留言 id / 状态形状不对", async () => {
    await withRig(async (rig, ws) => {
      const id = await post(rig, ME, ws, SAM, "x");
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: NOBODY, noteId: id, state: "done" })), "no-identity");
      assert.equal(await codeOf(helper(rig, "note-retract", { identityId: NOBODY, noteId: id })), "no-identity");
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: ME, noteId: "../x", state: "done" })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: ME, noteId: id, state: "closed" })), "invalid");
      assert.equal(await codeOf(helper(rig, "note-retract", { identityId: ME, noteId: 7 })), "invalid");
    });
  });
});

describe("助手：读的界与卫生", { skip: POSIX_ONLY }, () => {
  test("指纹没变回 unchanged；变了回全量", async () => {
    await withRig(async (rig, ws) => {
      const empty = await listNotes(rig);
      assert.equal(empty.notes.sig, "none");
      assert.deepEqual(empty.notes.items, []);
      assert.equal((await listNotes(rig, "none")).notes.unchanged, true);
      await post(rig, ME, ws, SAM, "一");
      const first = await listNotes(rig, "none");
      assert.equal(first.notes.items?.length, 1);
      const again = await listNotes(rig, first.notes.sig);
      assert.equal(again.notes.unchanged, true);
      assert.equal(again.notes.items, undefined);
    });
  });

  test("坏行跳过不致命；上一次写到一半留下的半截行不会粘坏下一条；手写的越权记录不生效", async () => {
    await withRig(async (rig, ws) => {
      const good = await post(rig, ME, ws, SAM, "好的一条");
      await appendFile(notesFile(rig), 'not json\n{"kind":"note","id":"zz"}\n[1,2]\n');
      // 写不成 UTF-8 的一行
      await appendFile(notesFile(rig), Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]));
      // 越权：旁人标完成、收件人撤回——读的时候按同一条规矩再核，不生效
      await appendFile(notesFile(rig), `${JSON.stringify({ v: 1, kind: "state", note: good, state: "done", by: JORDAN, at: 1 })}\n`);
      await appendFile(notesFile(rig), `${JSON.stringify({ v: 1, kind: "retract", note: good, by: SAM, at: 1 })}\n`);
      // 写到一半被 kill：没有换行收尾
      await appendFile(notesFile(rig), '{"v":1,"kind":"note","id":"0123456789abcdef","ws":"');
      const next = await post(rig, SAM, ws, ME, "半截之后的一条");
      const items = (await listNotes(rig)).notes.items ?? [];
      assert.deepEqual(items.map((n) => n.id).sort(), [good, next].sort());
      assert.equal(items.find((n) => n.id === good)?.state, "open");
    });
  });

  test("最多回 300 条（标 truncated）；文件超过 1 MiB 只读尾巴（标 truncated）", async () => {
    await withRig(async (rig, ws) => {
      const shared = join(rig.home, ".orbita-shared");
      const line = (i: number, text: string): string =>
        `${JSON.stringify({ v: 1, kind: "note", id: i.toString(16).padStart(16, "0"), ws, from: SAM, to: ME, text, about: null, at: 1000 + i })}\n`;
      await writeFile(join(shared, "notes.jsonl"), Array.from({ length: 320 }, (_, i) => line(i, "短")).join(""), { mode: 0o600 });
      let data = await listNotes(rig);
      assert.equal(data.notes.items?.length, 300);
      assert.equal(data.notes.truncated, true);
      assert.equal(data.notes.items?.[0]?.id, (319).toString(16).padStart(16, "0"));
      // 每条约 1.2 KB × 1000 条 ≈ 1.2 MiB：只读最后 1 MiB
      await writeFile(join(shared, "notes.jsonl"), Array.from({ length: 1000 }, (_, i) => line(i, "长".repeat(400))).join(""), { mode: 0o600 });
      data = await listNotes(rig);
      assert.equal(data.notes.truncated, true);
      assert.ok((data.notes.items?.length ?? 0) <= 300);
      assert.equal(data.notes.items?.[0]?.id, (999).toString(16).padStart(16, "0"));
    });
  });

  test("追加之后超过 4 MiB：在锁里压成最后 1 MiB（compacted 打头），看到的不变、仍标 truncated", async () => {
    await withRig(async (rig, ws) => {
      const shared = join(rig.home, ".orbita-shared");
      const line = (i: number): string =>
        `${JSON.stringify({ v: 1, kind: "note", id: i.toString(16).padStart(16, "0"), ws, from: SAM, to: ME, text: "长".repeat(600), about: null, at: 1000 + i })}\n`;
      const count = Math.ceil((4 * 1024 * 1024) / Buffer.byteLength(line(0)));
      await writeFile(join(shared, "notes.jsonl"), Array.from({ length: count }, (_, i) => line(i)).join(""), { mode: 0o600 });
      const newest = await post(rig, ME, ws, SAM, "压缩之后还在");
      const size = (await stat(notesFile(rig))).size;
      assert.ok(size <= 1024 * 1024 + 200, `size ${size}`);
      const raw = await readFile(notesFile(rig), "utf8");
      assert.match(raw.split("\n")[0] ?? "", /"kind": ?"compacted"/);
      assert.equal((await stat(notesFile(rig))).mode & 0o777, 0o600);
      const data = await listNotes(rig);
      assert.equal(data.notes.truncated, true);
      assert.equal(data.notes.items?.[0]?.id, newest);
    });
  });

  test("几个客户端同时发、同时标：一条不丢、行不交错", async () => {
    await withRig(async (rig, ws) => {
      const clients = [ME, SAM, JORDAN, ME, SAM, JORDAN];
      const perClient = 8;
      const ids = await Promise.all(
        clients.map(async (who, index) => {
          const mine: string[] = [];
          for (let i = 0; i < perClient; i += 1) {
            mine.push(await post(rig, who, ws, "everyone", `客户端 ${index} 第 ${i} 条 ${"字".repeat(500)}`));
          }
          return mine;
        }),
      );
      const all = ids.flat();
      assert.equal(new Set(all).size, clients.length * perClient);
      // 同时标完成：都是写给所有人的，谁标都行
      await Promise.all(all.slice(0, 12).map((id, i) => helper(rig, "note-mark", { identityId: clients[i % clients.length], noteId: id, state: "done" })));
      const raw = await readFile(notesFile(rig), "utf8");
      const lines = raw.split("\n").filter((l) => l !== "");
      assert.equal(lines.length, clients.length * perClient + 12);
      for (const l of lines) assert.doesNotThrow(() => JSON.parse(l), l.slice(0, 80));
      const items = (await listNotes(rig)).notes.items ?? [];
      assert.equal(items.length, clients.length * perClient);
      assert.equal(items.filter((n) => n.state === "done").length, 12);
    });
  });
});

describe("助手：评论串（comment-post / thread-mark）", { skip: POSIX_ONLY }, () => {
  const ANCHOR: NoteAnchor = { turn: 3, role: "assistant", text: "建议用 1% 分位作阈值", before: "建议用训练集内部最近邻距离的", after: "，这样不依赖生成样本。" };
  const LINK = "lk-0123456789abcdef";

  async function samOwnsSession(rig: TestRig): Promise<void> {
    await writeFile(join(rig.home, ".orbita-shared", "owners.json"), JSON.stringify({ owners: [{ sessionId: SESSION, id: SAM, at: 1 }] }));
  }

  async function comment(rig: TestRig, from: string, ws: string, extra: Record<string, unknown>): Promise<string> {
    const data = await helper<{ id: string }>(rig, "comment-post", { identityId: from, workspaceId: ws, about: SESSION, text: "评论", ...extra });
    return data.id;
  }

  async function items(rig: TestRig): Promise<(ListedNote & { thread?: string; re?: string; link?: string; doneAt?: number | null })[]> {
    return (await listNotes(rig)).notes.items ?? [];
  }

  test("新开一串写给会话主人（不由客户端传收件人）；回复带 thread / re，抄第一条的锚，写给主人", async () => {
    await withRig(async (rig, ws) => {
      await samOwnsSession(rig);
      const root = await comment(rig, ME, ws, { anchor: ANCHOR, to: JORDAN });
      const reply = await comment(rig, JORDAN, ws, { thread: root, re: root, text: "同意" });
      const listed = await items(rig);
      const head = listed.find((n) => n.id === root);
      const second = listed.find((n) => n.id === reply);
      assert.equal(head?.to, SAM);
      assert.deepEqual(head?.anchor, ANCHOR);
      assert.equal(head?.thread, undefined);
      assert.equal(second?.thread, root);
      assert.equal(second?.re, root);
      assert.deepEqual(second?.anchor, ANCHOR);
      assert.equal(second?.to, SAM);
    });
  });

  test("主人回复：写给开这一串的人；主人也能在自己的会话上开一串", async () => {
    await withRig(async (rig, ws) => {
      await samOwnsSession(rig);
      const root = await comment(rig, ME, ws, { anchor: ANCHOR });
      const answer = await comment(rig, SAM, ws, { thread: root });
      assert.equal((await items(rig)).find((n) => n.id === answer)?.to, ME);
      const own = await comment(rig, SAM, ws, { anchor: ANCHOR });
      const mine = (await items(rig)).find((n) => n.id === own);
      assert.equal(mine?.from, SAM);
      assert.equal(mine?.to, SAM);
    });
  });

  test("拒绝：锚与 thread 恰有其一、re 得是这一串里的、串不在 / 已完成 / 是别的会话的、找不到主人；一条都没写进去", async () => {
    await withRig(async (rig, ws) => {
      const base = { identityId: ME, workspaceId: ws, about: SESSION, text: "x" };
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, anchor: ANCHOR })), "unaddressable");
      await samOwnsSession(rig);
      const bad = (anchor: unknown): Promise<string> => codeOf(helper(rig, "comment-post", { ...base, anchor }));
      assert.equal(await bad("第 3 轮"), "invalid");
      assert.equal(await bad({ ...ANCHOR, turn: 0 }), "invalid");
      assert.equal(await bad({ ...ANCHOR, role: "tool" }), "invalid");
      assert.equal(await bad({ ...ANCHOR, text: "字".repeat(NOTE_ANCHOR_TEXT_MAX + 1) }), "invalid");
      assert.equal(await bad({ ...ANCHOR, before: "字".repeat(NOTE_ANCHOR_CONTEXT_MAX + 1) }), "invalid");
      assert.equal(await bad({ ...ANCHOR, after: "a‮b" }), "invalid");
      assert.equal(await codeOf(helper(rig, "comment-post", base)), "invalid");
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, about: null, anchor: ANCHOR })), "invalid");
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, anchor: ANCHOR, thread: "0123456789abcdef" })), "invalid");
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, anchor: ANCHOR, link: "mirror" })), "invalid");
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, thread: "0123456789abcdef" })), "thread-gone");
      assert.deepEqual(await items(rig), []);
      const root = await comment(rig, ME, ws, { anchor: ANCHOR });
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, thread: root, re: "ffffffffffffffff" })), "invalid");
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, thread: root, about: "11111111-1111-4111-8111-111111111111" })), "unaddressable");
      await writeFile(
        join(rig.home, ".orbita-shared", "owners.json"),
        JSON.stringify({ owners: [{ sessionId: SESSION, id: SAM, at: 1 }, { sessionId: "11111111-1111-4111-8111-111111111111", id: SAM, at: 1 }] }),
      );
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, thread: root, about: "11111111-1111-4111-8111-111111111111" })), "invalid");
      assert.equal(await codeOf(helper(rig, "thread-mark", { identityId: SAM, thread: root, state: "done" })), "ok");
      assert.equal(await codeOf(helper(rig, "comment-post", { ...base, thread: root })), "thread-done");
      assert.equal((await items(rig)).length, 1);
    });
  });

  test("整串标完成 / 重新打开：在串里写过的、主人都行，旁人不行；所有条一起变", async () => {
    await withRig(async (rig, ws) => {
      await samOwnsSession(rig);
      await nameOnRig(rig, NOBODY, "Nobody");
      const root = await comment(rig, ME, ws, { anchor: ANCHOR });
      const reply = await comment(rig, JORDAN, ws, { thread: root });
      assert.equal(await codeOf(helper(rig, "thread-mark", { identityId: NOBODY, thread: root, state: "done" })), "not-allowed");
      assert.equal(await codeOf(helper(rig, "thread-mark", { identityId: ME, thread: "ffffffffffffffff", state: "done" })), "not-found");
      assert.equal(await codeOf(helper(rig, "thread-mark", { identityId: ME, thread: root, state: "gone" })), "invalid");
      assert.equal(await codeOf(helper(rig, "thread-mark", { identityId: JORDAN, thread: root, state: "done" })), "ok");
      let listed = await items(rig);
      assert.deepEqual(
        [root, reply].map((id) => [listed.find((n) => n.id === id)?.state, listed.find((n) => n.id === id)?.doneBy]),
        [
          ["done", JORDAN],
          ["done", JORDAN],
        ],
      );
      assert.equal(await codeOf(helper(rig, "thread-mark", { identityId: SAM, thread: root, state: "open" })), "ok");
      listed = await items(rig);
      assert.deepEqual([root, reply].map((id) => listed.find((n) => n.id === id)?.state), ["open", "open"]);
    });
  });

  test("撤回：每人只撤自己那条；第一条撤回了，回复还在", async () => {
    await withRig(async (rig, ws) => {
      await samOwnsSession(rig);
      const root = await comment(rig, ME, ws, { anchor: ANCHOR });
      const reply = await comment(rig, JORDAN, ws, { thread: root });
      assert.equal(await codeOf(helper(rig, "note-retract", { identityId: ME, noteId: reply })), "not-allowed");
      assert.equal(await codeOf(helper(rig, "note-retract", { identityId: ME, noteId: root })), "ok");
      assert.deepEqual((await items(rig)).map((n) => n.id), [reply]);
      const answer = await comment(rig, SAM, ws, { thread: root });
      assert.equal((await items(rig)).find((n) => n.id === answer)?.thread, root);
    });
  });

  test("老的写法 note-post 带锚：拒，说去 comment-post", async () => {
    await withRig(async (rig, ws) => {
      await samOwnsSession(rig);
      const result = await codeOf(helper(rig, "note-post", { identityId: ME, workspaceId: ws, to: SAM, text: "x", about: SESSION, anchor: ANCHOR }));
      assert.equal(result, "invalid");
    });
  });

  test("文件里坏了的锚只丢锚；回复没锚、thread 形状不对、link 没 about：整条不认；老助手写的普通留言照旧", async () => {
    await withRig(async (rig, ws) => {
      const line = (id: string, over: Record<string, unknown>): string =>
        `${JSON.stringify({ v: 1, kind: "note", id, ws, from: SAM, to: ME, text: "t", about: SESSION, at: 1000, anchor: ANCHOR, ...over })}\n`;
      await writeFile(
        notesFile(rig),
        line("0000000000000001", { anchor: { ...ANCHOR, role: "tool" } }) +
          line("0000000000000002", { about: null }) +
          line("0000000000000003", { to: "everyone" }) +
          line("0000000000000004", {}) +
          line("0000000000000005", { thread: "0000000000000004", anchor: undefined }) +
          line("0000000000000006", { thread: "x" }) +
          line("0000000000000007", { link: LINK, about: null, anchor: undefined }) +
          line("0000000000000008", { thread: "0000000000000004", re: "0000000000000004" }),
        { mode: 0o600 },
      );
      const listed = await items(rig);
      assert.deepEqual(
        listed.map((n) => [n.id, n.anchor === undefined ? "plain" : n.thread === undefined ? "comment" : "reply"]).sort(),
        [
          ["0000000000000001", "plain"],
          ["0000000000000002", "plain"],
          ["0000000000000003", "plain"],
          ["0000000000000004", "comment"],
          ["0000000000000008", "reply"],
        ],
      );
    });
  });

  test("老客户端标第一条（不带 thread 的 state）：只改第一条，新客户端按第一条读整串的状态", async () => {
    await withRig(async (rig, ws) => {
      await samOwnsSession(rig);
      const root = await comment(rig, ME, ws, { anchor: ANCHOR });
      const reply = await comment(rig, JORDAN, ws, { thread: root });
      assert.equal(await codeOf(helper(rig, "note-mark", { identityId: SAM, noteId: root, state: "done" })), "ok");
      const listed = await items(rig);
      assert.equal(listed.find((n) => n.id === root)?.state, "done");
      assert.equal(listed.find((n) => n.id === reply)?.state, "open");
    });
  });

  describe("镜像上的评论", () => {
    const SID = "22222222-2222-4222-8222-222222222222";

    async function linkMine(rig: TestRig, ws: string): Promise<void> {
      await helper(rig, "mirror-link", { linkId: LINK, cloudWorkspaceId: ws, identityId: ME, client: { name: "orbita", version: "0.0.0-test" } });
    }

    async function copyOf(rig: TestRig, sid: string): Promise<void> {
      const dir = join(rig.home, ".orbita-shared", "mirrors", LINK, "sessions");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${sid}.meta.json`), JSON.stringify({ sessionId: sid, generation: 1, bytes: 0 }));
    }

    test("写给关联的主人，带 link；副本不在时别人写不了，主人自己写得了", async () => {
      await withRig(async (rig, ws) => {
        await linkMine(rig, ws);
        const base = { workspaceId: ws, about: SID, link: LINK, text: "x", anchor: ANCHOR };
        assert.equal(await codeOf(helper(rig, "comment-post", { ...base, identityId: SAM })), "unaddressable");
        assert.equal(await codeOf(helper(rig, "comment-post", { ...base, identityId: ME })), "ok");
        await copyOf(rig, SID);
        const id = (await helper<{ id: string }>(rig, "comment-post", { ...base, identityId: SAM })).id;
        const listed = (await items(rig)).find((n) => n.id === id);
        assert.equal(listed?.to, ME);
        assert.equal(listed?.link, LINK);
        assert.equal(await codeOf(helper(rig, "comment-post", { ...base, identityId: SAM, link: "lk-ffffffffffffffff" })), "unaddressable");
      });
    });

    test("删副本（mirror-remove）连同它上面的评论与它们的标记一起删；别的会话、不带 link 的不动", async () => {
      await withRig(async (rig, ws) => {
        await samOwnsSession(rig);
        await linkMine(rig, ws);
        await copyOf(rig, SID);
        const other = "33333333-3333-4333-8333-333333333333";
        await copyOf(rig, other);
        const doomed = await comment(rig, SAM, ws, { about: SID, link: LINK, anchor: ANCHOR });
        await comment(rig, ME, ws, { about: SID, link: LINK, thread: doomed });
        await helper(rig, "thread-mark", { identityId: ME, thread: doomed, state: "done" });
        const kept = await comment(rig, SAM, ws, { about: other, link: LINK, anchor: ANCHOR });
        const cloud = await comment(rig, ME, ws, { anchor: ANCHOR });
        await helper(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID] });
        assert.deepEqual((await items(rig)).map((n) => n.id).sort(), [kept, cloud].sort());
        assert.equal((await readFile(notesFile(rig), "utf8")).includes(doomed), false);
        assert.equal((await stat(notesFile(rig))).mode & 0o777, 0o600);
        await helper(rig, "mirror-unlink", { linkId: LINK, identityId: ME });
        assert.deepEqual((await items(rig)).map((n) => n.id), [cloud]);
      });
    });

    test("comment-import：只有关联的主人；全写成我写给我的、带 link，回复按 key 指回第一条，完成的整串标完成", async () => {
      await withRig(async (rig, ws) => {
        await linkMine(rig, ws);
        const entries = [
          { key: "000000000000000a", about: SID, text: "第一条", anchor: ANCHOR, at: 10, state: "done" },
          { key: "000000000000000b", about: SID, text: "回复", anchor: ANCHOR, at: 20, thread: "000000000000000a", re: "000000000000000a" },
        ];
        assert.equal(await codeOf(helper(rig, "comment-import", { identityId: SAM, linkId: LINK, entries })), "refused");
        assert.equal(await codeOf(helper(rig, "comment-import", { identityId: ME, linkId: LINK, entries: [entries[1]] })), "invalid");
        const { ids } = await helper<{ ids: Record<string, string> }>(rig, "comment-import", { identityId: ME, linkId: LINK, entries });
        const root = ids["000000000000000a"];
        const listed = await items(rig);
        const head = listed.find((n) => n.id === root);
        const reply = listed.find((n) => n.id === ids["000000000000000b"]);
        assert.equal(head?.from, ME);
        assert.equal(head?.to, ME);
        assert.equal(head?.link, LINK);
        assert.equal(head?.state, "done");
        assert.equal(reply?.thread, root);
        assert.equal(reply?.re, root);
        assert.equal(reply?.state, "done");
      });
    });

    test("comment-import：日期在将来的按现在记", async () => {
      await withRig(async (rig, ws) => {
        await linkMine(rig, ws);
        const future = Date.now() + 10 * 365 * 24 * 3600 * 1000;
        const { ids } = await helper<{ ids: Record<string, string> }>(rig, "comment-import", {
          identityId: ME,
          linkId: LINK,
          entries: [{ key: "000000000000000a", about: SID, text: "将来的", anchor: ANCHOR, at: future }],
        });
        const raw = (await readFile(notesFile(rig), "utf8")).split("\n").filter((line) => line.includes(ids["000000000000000a"] ?? "-"));
        const at = (JSON.parse(raw[0] ?? "{}") as { at?: number }).at ?? future;
        assert.ok(at <= Date.now(), `at=${at}`);
      });
    });

    describe("经引用传上来的副本：删的时候评论挪到一边，再传上来放回", () => {
      const NEW_LINK = "lk-1111111111111111";

      async function referredCopy(rig: TestRig, sid: string, link = LINK): Promise<void> {
        const dir = join(rig.home, ".orbita-shared", "mirrors", link, "sessions");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `${sid}.meta.json`), JSON.stringify({ sessionId: sid, generation: 1, bytes: 0, referred: true }));
      }

      async function linkAs(rig: TestRig, link: string, ws: string): Promise<void> {
        await helper(rig, "mirror-link", { linkId: link, cloudWorkspaceId: ws, identityId: ME, client: { name: "orbita", version: "0.0.0-test" } });
      }

      function parkedFile(rig: TestRig): string {
        return join(rig.home, ".orbita-shared", "parked-comments.json");
      }

      test("mirror-remove：队友那边看不到了（list 里没有），回执里带着整串（作者、回复、完成状态）；重来一次照样带；工作区里的会话照旧删", async () => {
        await withRig(async (rig, ws) => {
          await linkMine(rig, ws);
          await referredCopy(rig, SESSION);
          await copyOf(rig, SID);
          const root = await comment(rig, SAM, ws, { link: LINK, anchor: ANCHOR });
          const reply = await comment(rig, JORDAN, ws, { link: LINK, thread: root, re: root });
          const mine = await comment(rig, ME, ws, { link: LINK, thread: root });
          await helper(rig, "thread-mark", { identityId: SAM, thread: root, state: "done" });
          const plain = await comment(rig, SAM, ws, { about: SID, link: LINK, anchor: ANCHOR });
          const first = await helper<{ parked: ListedNote[] }>(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION, SID] });
          assert.deepEqual((await items(rig)).map((n) => n.id), []);
          const byId = new Map(first.parked.map((n) => [n.id, n]));
          assert.deepEqual([...byId.keys()].sort(), [root, reply, mine].sort());
          assert.equal(byId.get(root)?.from, SAM);
          assert.equal(byId.get(reply)?.from, JORDAN);
          assert.equal((byId.get(reply) as { re?: string } | undefined)?.re, root);
          assert.equal(byId.get(root)?.state, "done");
          assert.equal(byId.get(root)?.doneBy, SAM);
          assert.equal(byId.has(plain), false);
          assert.equal((await stat(parkedFile(rig))).mode & 0o777, 0o600);
          const again = await helper<{ parked: ListedNote[] }>(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
          assert.deepEqual(again.parked.map((n) => n.id).sort(), [root, reply, mine].sort());
          const other = await helper<{ parked: ListedNote[] }>(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID] });
          assert.deepEqual(other.parked, []);
        });
      });

      test("comment-restore：只有主人、只在这条副本又在时；id、作者、时间、回复、完成状态原样放回，队友能接着回；再放一次一条不多", async () => {
        await withRig(async (rig, ws) => {
          await linkMine(rig, ws);
          await referredCopy(rig, SESSION);
          const root = await comment(rig, SAM, ws, { link: LINK, anchor: ANCHOR });
          const reply = await comment(rig, JORDAN, ws, { link: LINK, thread: root, re: root });
          await helper(rig, "thread-mark", { identityId: SAM, thread: root, state: "done" });
          const before = new Map((await items(rig)).map((n) => [n.id, n]));
          await helper(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
          assert.equal(await codeOf(helper(rig, "comment-restore", { identityId: SAM, linkId: LINK, sessionIds: [SESSION] })), "refused");
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION] }), { restored: 0 });
          await referredCopy(rig, SESSION);
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION] }), { restored: 2 });
          const after = await items(rig);
          assert.deepEqual(after.map((n) => n.id).sort(), [root, reply].sort());
          for (const note of after) {
            const was = before.get(note.id);
            assert.equal(note.from, was?.from);
            assert.equal(note.to, ME);
            assert.equal(note.text, was?.text);
            assert.equal(note.link, LINK);
            assert.equal(note.state, "done");
          }
          assert.equal(after.find((n) => n.id === reply)?.thread, root);
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION] }), { restored: 0 });
          assert.equal((await items(rig)).length, 2);
          await helper(rig, "thread-mark", { identityId: SAM, thread: root, state: "open" });
          assert.equal(await codeOf(comment(rig, SAM, ws, { link: LINK, thread: root })), "ok");
        });
      });

      test("comment-restore：states 是主人在本机改过的整串状态，放回之后照它改；不是这几串的不认", async () => {
        await withRig(async (rig, ws) => {
          await linkMine(rig, ws);
          await referredCopy(rig, SESSION);
          const root = await comment(rig, SAM, ws, { link: LINK, anchor: ANCHOR });
          await helper(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
          await referredCopy(rig, SESSION);
          await helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION], states: [{ thread: root, state: "done" }, { thread: "00000000000000ff", state: "done" }] });
          const head = (await items(rig)).find((n) => n.id === root);
          assert.equal(head?.state, "done");
          assert.equal(head?.doneBy, ME);
          assert.equal(await codeOf(helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION], states: [{ thread: root, state: "gone" }] })), "invalid");
        });
      });

      test("停止共享（mirror-unlink）也挪；重新共享到同一个工作区（新关联）放回来，挂在新关联上；别的工作区的副本放不回去", async () => {
        await withRig(async (rig, ws) => {
          await linkMine(rig, ws);
          await referredCopy(rig, SESSION);
          const root = await comment(rig, SAM, ws, { link: LINK, anchor: ANCHOR });
          const gone = await helper<{ parked: ListedNote[] }>(rig, "mirror-unlink", { linkId: LINK, identityId: ME });
          assert.deepEqual(gone.parked.map((n) => n.id), [root]);
          assert.deepEqual((await items(rig)).map((n) => n.id), []);
          const repeat = await helper<{ parked: ListedNote[] }>(rig, "mirror-unlink", { linkId: LINK, identityId: ME });
          assert.deepEqual(repeat.parked.map((n) => n.id), [root]);
          const dir = join(rig.home, "proj2");
          await mkdir(dir, { recursive: true });
          const elsewhere = (await addRemoteWorkspace(rig.exec, "local", { dir, name: "另一个", identityId: ME })).id;
          const ELSEWHERE_LINK = "lk-2222222222222222";
          await linkAs(rig, ELSEWHERE_LINK, elsewhere);
          await referredCopy(rig, SESSION, ELSEWHERE_LINK);
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: ELSEWHERE_LINK, sessionIds: [SESSION] }), { restored: 0 });
          await linkAs(rig, NEW_LINK, ws);
          await referredCopy(rig, SESSION, NEW_LINK);
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: NEW_LINK, sessionIds: [SESSION] }), { restored: 1 });
          const back = (await items(rig)).find((n) => n.id === root);
          assert.equal(back?.link, NEW_LINK);
          assert.equal(back?.from, SAM);
        });
      });

      interface ParkedEntry {
        id: string;
        owner: string;
        parkedAt: number;
      }

      async function readParked(rig: TestRig): Promise<ParkedEntry[]> {
        return (JSON.parse(await readFile(parkedFile(rig), "utf8")) as { notes: ParkedEntry[] }).notes;
      }

      async function writeParked(rig: TestRig, notes: ParkedEntry[]): Promise<void> {
        await writeFile(parkedFile(rig), JSON.stringify({ v: 1, notes }), { mode: 0o600 });
      }

      async function noteLines(rig: TestRig, id: string): Promise<number> {
        const raw = await readFile(notesFile(rig), "utf8");
        return raw.split("\n").filter((line) => line.includes(`"kind": "note"`) || line.includes(`"kind":"note"`)).filter((line) => line.includes(id)).length;
      }

      async function parkTwo(rig: TestRig, ws: string): Promise<{ mine: string; theirs: string }> {
        await linkMine(rig, ws);
        await referredCopy(rig, SESSION);
        const mine = await comment(rig, SAM, ws, { link: LINK, anchor: ANCHOR });
        const theirs = await comment(rig, JORDAN, ws, { link: LINK, anchor: ANCHOR });
        await helper(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
        await writeParked(rig, (await readParked(rig)).map((n) => (n.id === theirs ? { ...n, owner: SAM } : n)));
        return { mine, theirs };
      }

      test("回执只带回删的人自己名下的：同一关联下记在别人名下的挪开评论不给", async () => {
        await withRig(async (rig, ws) => {
          const { mine, theirs } = await parkTwo(rig, ws);
          const again = await helper<{ parked: ListedNote[] }>(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
          assert.deepEqual(again.parked.map((n) => n.id), [mine]);
          assert.equal(again.parked.some((n) => n.id === theirs), false);
        });
      });

      test("comment-restore 只放回调用的人自己名下的；别人名下的留在挪开的文件里", async () => {
        await withRig(async (rig, ws) => {
          const { mine, theirs } = await parkTwo(rig, ws);
          await referredCopy(rig, SESSION);
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION] }), { restored: 1 });
          assert.deepEqual((await items(rig)).map((n) => n.id), [mine]);
          assert.deepEqual((await readParked(rig)).map((n) => n.id), [theirs]);
        });
      });

      test("comment-restore：放回去的从挪开的文件里拿掉；notes.jsonl 里已有的 id 不再写第二遍", async () => {
        await withRig(async (rig, ws) => {
          await linkMine(rig, ws);
          await referredCopy(rig, SESSION);
          const root = await comment(rig, SAM, ws, { link: LINK, anchor: ANCHOR });
          await helper(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
          const saved = await readParked(rig);
          await referredCopy(rig, SESSION);
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION] }), { restored: 1 });
          assert.deepEqual(await readParked(rig), []);
          await writeParked(rig, saved);
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION] }), { restored: 0 });
          assert.equal(await noteLines(rig, root), 1);
          assert.deepEqual((await items(rig)).map((n) => n.id), [root]);
        });
      });

      async function refillAndRemove(rig: TestRig, ws: string, fill: (sample: ParkedEntry, now: number) => ParkedEntry[]): Promise<Set<string>> {
        await linkMine(rig, ws);
        await referredCopy(rig, SESSION);
        await comment(rig, SAM, ws, { link: LINK, anchor: ANCHOR });
        await helper(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
        const [sample] = await readParked(rig);
        assert.ok(sample !== undefined);
        await writeParked(rig, fill(sample, Date.now()));
        await referredCopy(rig, SESSION);
        await comment(rig, JORDAN, ws, { link: LINK, anchor: ANCHOR });
        await helper(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
        return new Set((await readParked(rig)).map((n) => n.id));
      }

      const DAY = 24 * 3600 * 1000;
      const hexId = (i: number): string => i.toString(16).padStart(16, "0");

      test("挪开的文件：放满一年的下次改写时丢掉，不满一年的留着", async () => {
        await withRig(async (rig, ws) => {
          const ids = await refillAndRemove(rig, ws, (sample, now) => [
            { ...sample, id: hexId(1), parkedAt: now - 366 * DAY },
            { ...sample, id: hexId(2), parkedAt: now - 364 * DAY },
          ]);
          assert.equal(ids.has(hexId(1)), false);
          assert.equal(ids.has(hexId(2)), true);
          assert.equal(ids.size, 2);
        });
      });

      test("挪开的文件：最多留三千条，丢的是最早挪开的", async () => {
        await withRig(async (rig, ws) => {
          const ids = await refillAndRemove(rig, ws, (sample, now) =>
            Array.from({ length: 3001 }, (_, i) => ({ ...sample, id: hexId(0x1000 + i), parkedAt: now - DAY - i })),
          );
          assert.equal(ids.size, 3000);
          assert.equal(ids.has(hexId(0x1000)), true);
          assert.equal(ids.has(hexId(0x1000 + 2999)), false);
          assert.equal(ids.has(hexId(0x1000 + 3000)), false);
        });
      });

      test("工作区里的会话（副本不带 referred）照旧连评论一起删，不挪", async () => {
        await withRig(async (rig, ws) => {
          await linkMine(rig, ws);
          await copyOf(rig, SESSION);
          await comment(rig, SAM, ws, { link: LINK, anchor: ANCHOR });
          const removed = await helper<{ parked: ListedNote[] }>(rig, "mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SESSION] });
          assert.deepEqual(removed.parked, []);
          await copyOf(rig, SESSION);
          assert.deepEqual(await helper(rig, "comment-restore", { identityId: ME, linkId: LINK, sessionIds: [SESSION] }), { restored: 0 });
          assert.deepEqual(await items(rig), []);
        });
      });
    });
  });

  test("文件里手写的整串标记：写的人既没在串里写过、也不是收件人，读的时候不认；串里的人写的认", async () => {
    await withRig(async (rig, ws) => {
      await samOwnsSession(rig);
      const root = await comment(rig, ME, ws, { anchor: ANCHOR });
      const record = (by: string, at: number) => `${JSON.stringify({ v: 1, kind: "state", note: root, thread: true, state: "done", by, at })}\n`;
      await appendFile(notesFile(rig), record(NOBODY, Date.now()));
      assert.equal((await items(rig)).find((n) => n.id === root)?.state, "open");
      await appendFile(notesFile(rig), record(SAM, Date.now()));
      assert.equal((await items(rig)).find((n) => n.id === root)?.state, "done");
    });
  });
});

function workspaceWith(ws: string, overrides: Partial<RemoteWorkspace> = {}): RemoteWorkspace {
  return {
    id: ws,
    host: "本地",
    dir: "/proj",
    name: "测试工作区",
    me: ME,
    connection: { status: "online", syncedAt: 1 },
    sessions: [{ host: "本地", dir: "/proj", id: SESSION, title: "一条会话", author: { id: SAM, name: "Sam" }, state: "idle", lastActiveAt: 1 }],
    notes: {
      items: [],
      truncated: false,
      people: [
        { id: ME, name: "Alex" },
        { id: SAM, name: "Sam" },
        { id: JORDAN, name: "Jordan" },
      ],
    },
    ...overrides,
  };
}

const CONFIG: RemoteConfig = {
  hosts: [{ id: "h1", name: "本地", ssh: "local", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } }],
  links: [],
};

describe("主进程：发 / 改之前先按快照拒，拒了不调助手", { skip: POSIX_ONLY }, () => {
  test("每一种拒绝都不连互联电脑；过了才交给助手，成功后同步一次", async () => {
    await withRig(async (rig, ws) => {
      let snapshot: RemoteSnapshot = { workspaces: [workspaceWith(ws)] };
      let syncs = 0;
      const service = new RemoteNotesService({
        exec: rig.exec,
        loadConfig: async () => CONFIG,
        getSnapshot: () => snapshot,
        sync: async () => {
          syncs += 1;
        },
      });
      const okPost = { host: "本地", workspaceId: ws, to: SAM, text: "你好", about: null };
      const calls = rig.calls();
      const refusals = [
        await service.post({ ...okPost, host: "别的云电脑" }),
        await service.post({ ...okPost, workspaceId: "ws-ffffffffffff" }),
        await service.post({ ...okPost, to: ME }),
        await service.post({ ...okPost, to: NOBODY }),
        await service.post({ ...okPost, about: "11111111-1111-4111-8111-111111111111" }),
      ];
      assert.deepEqual(
        refusals.map((r) => (r.ok ? "ok" : r.failure)),
        ["offline", "unknown-workspace", "invalid", "unknown-recipient", "invalid"],
      );
      snapshot = { workspaces: [workspaceWith(ws, { me: null })] };
      const noName = await service.post(okPost);
      assert.equal(noName.ok ? "ok" : noName.failure, "no-name");
      assert.equal(rig.calls(), calls, "拒绝不该调助手");
      assert.equal(syncs, 0);

      snapshot = { workspaces: [workspaceWith(ws)] };
      assert.deepEqual(await service.post({ ...okPost, about: SESSION }), { ok: true });
      assert.equal(syncs, 1);
      const posted = (await listNotes(rig)).notes.items?.[0];
      assert.equal(posted?.about, SESSION);
    });
  });

  test("改：不在快照里、越权（旁人标、收件人撤回）都不调助手；已经是那个状态的什么都不做", async () => {
    await withRig(async (rig, ws) => {
      const toSam = await post(rig, SAM, ws, JORDAN, "Sam 给 Jordan 的");
      const toMe = await post(rig, SAM, ws, ME, "Sam 给我的");
      const raw = parseHelperNotes((await listNotes(rig)).notes, undefined);
      const notes = workspaceNotes(raw, ws, workspaceWith(ws).notes.people, 0);
      const snapshot: RemoteSnapshot = { workspaces: [workspaceWith(ws, { notes })] };
      let syncs = 0;
      const service = new RemoteNotesService({
        exec: rig.exec,
        loadConfig: async () => CONFIG,
        getSnapshot: () => snapshot,
        sync: async () => {
          syncs += 1;
        },
      });
      const calls = rig.calls();
      const update = (noteId: string, action: RemoteNoteUpdateArgs["action"]): Promise<unknown> =>
        service.update({ host: "本地", workspaceId: ws, noteId, action }).then((r) => (r.ok ? "ok" : r.failure));
      assert.equal(await update("ffffffffffffffff", "done"), "not-found");
      assert.equal(await update(toSam, "done"), "not-allowed");
      assert.equal(await update(toSam, "retract"), "not-allowed");
      assert.equal(await update(toMe, "retract"), "not-allowed");
      assert.equal(await update(toMe, "reopen"), "ok");
      assert.equal(rig.calls(), calls, "拒绝与无事可做都不该调助手");
      assert.equal(await update(toMe, "done"), "ok");
      assert.equal(syncs, 1);
      assert.equal((await listNotes(rig)).notes.items?.find((n) => n.id === toMe)?.doneBy, ME);
    });
  });

  test("评论：先按快照拒（没起名、未署名、主人不在名册、快照里没有这条），都不调助手；自己的会话写得了；过了带着锚交给助手", async () => {
    await withRig(async (rig, ws) => {
      await writeFile(join(rig.home, ".orbita-shared", "owners.json"), JSON.stringify({ owners: [{ sessionId: SESSION, id: SAM, at: 1 }] }));
      const anchor: NoteAnchor = { turn: 1, role: "user", text: "一段话", before: "", after: "" };
      const session = workspaceWith(ws).sessions[0]!;
      let snapshot: RemoteSnapshot = { workspaces: [workspaceWith(ws)] };
      const service = new RemoteNotesService({ exec: rig.exec, loadConfig: async () => CONFIG, getSnapshot: () => snapshot, sync: async () => undefined });
      const comment = { host: "本地", workspaceId: ws, text: "评论", about: SESSION, anchor };
      const calls = rig.calls();
      const refused = async (ws2: RemoteWorkspace, args: Parameters<RemoteNotesService["postComment"]>[0] = comment): Promise<string> => {
        snapshot = { workspaces: [ws2] };
        const result = await service.postComment(args);
        return result.ok ? "ok" : `${result.failure}: ${result.detail}`;
      };
      const mirror = { ...session, origin: { kind: "mirror" as const, linkId: "lk-0123456789abcdef", syncedAt: 1, ownerOnline: true, readable: true } };
      const results = [
        await refused(workspaceWith(ws, { me: null })),
        await refused(workspaceWith(ws, { sessions: [mirror] })),
        await refused(workspaceWith(ws, { sessions: [{ ...session, author: null }] })),
        await refused(workspaceWith(ws, { notes: { ...workspaceWith(ws).notes, people: [{ id: ME, name: "Alex" }, { id: JORDAN, name: "Jordan" }] } })),
      ];
      assert.deepEqual(results, [
        "no-name: no name chosen on 本地 yet",
        "unaddressable: no such session in this shared workspace",
        "unaddressable: cannot comment on this session (unsigned)",
        "unaddressable: cannot comment on this session (owner-gone)",
      ]);
      assert.equal(rig.calls(), calls, "拒绝不该调助手");
      assert.deepEqual(await refused(workspaceWith(ws)), "ok");
      assert.deepEqual((await listNotes(rig)).notes.items?.[0]?.anchor, anchor);
      assert.equal((await listNotes(rig)).notes.items?.[0]?.to, SAM);
    });
  });

  test("评论：回复已完成的串先在本机拒；串被整串撤回了按助手的 thread-gone 回；助手不认 comment-post 是 old-helper", async () => {
    await withRig(async (rig, ws) => {
      await writeFile(join(rig.home, ".orbita-shared", "owners.json"), JSON.stringify({ owners: [{ sessionId: SESSION, id: SAM, at: 1 }] }));
      const anchor: NoteAnchor = { turn: 1, role: "user", text: "一段话", before: "", after: "" };
      const { id: root } = await helper<{ id: string }>(rig, "comment-post", { identityId: ME, workspaceId: ws, about: SESSION, text: "第一条", anchor });
      await helper(rig, "thread-mark", { identityId: ME, thread: root, state: "done" });
      const raw = parseHelperNotes((await listNotes(rig)).notes, undefined);
      const snapshot: RemoteSnapshot = { workspaces: [workspaceWith(ws, { notes: workspaceNotes(raw, ws, workspaceWith(ws).notes.people, 0) })] };
      let syncs = 0;
      const service = new RemoteNotesService({
        exec: rig.exec,
        loadConfig: async () => CONFIG,
        getSnapshot: () => snapshot,
        sync: async () => {
          syncs += 1;
        },
      });
      const calls = rig.calls();
      const done = await service.postComment({ host: "本地", workspaceId: ws, about: SESSION, text: "回复", thread: root });
      assert.equal(done.ok ? "ok" : done.failure, "thread-done");
      assert.equal(rig.calls(), calls);
      const gone = await service.postComment({ host: "本地", workspaceId: ws, about: SESSION, text: "回复", thread: "ffffffffffffffff" });
      assert.equal(gone.ok ? "ok" : gone.failure, "thread-gone");
      assert.equal(syncs, 1, "串没了：同步一次让页面跟上");
      const old: SshExecutor = async (request) => {
        const result = await rig.exec(request);
        return request.stdin?.includes('"comment-post"') === true
          ? { ...result, stdout: `${JSON.stringify({ ok: false, error: { code: "unknown-command", message: "unknown cmd: comment-post" } })}\n` }
          : result;
      };
      const older = new RemoteNotesService({ exec: old, loadConfig: async () => CONFIG, getSnapshot: () => snapshot, sync: async () => undefined });
      const refused = await older.postComment({ host: "本地", workspaceId: ws, about: SESSION, text: "x", anchor });
      assert.equal(refused.ok ? "ok" : refused.failure, "old-helper");
    });
  });

  test("标整串：不在快照里、旁人都不调助手；已经是那个状态什么都不做；过了整串一起变", async () => {
    await withRig(async (rig, ws) => {
      await writeFile(join(rig.home, ".orbita-shared", "owners.json"), JSON.stringify({ owners: [{ sessionId: SESSION, id: SAM, at: 1 }] }));
      const anchor: NoteAnchor = { turn: 1, role: "user", text: "一段话", before: "", after: "" };
      const { id: root } = await helper<{ id: string }>(rig, "comment-post", { identityId: SAM, workspaceId: ws, about: SESSION, text: "第一条", anchor });
      const { id: reply } = await helper<{ id: string }>(rig, "comment-post", { identityId: ME, workspaceId: ws, about: SESSION, text: "回复", thread: root });
      const raw = parseHelperNotes((await listNotes(rig)).notes, undefined);
      const notes = workspaceNotes(raw, ws, workspaceWith(ws).notes.people, 0);
      const snapshot: RemoteSnapshot = { workspaces: [workspaceWith(ws, { notes })] };
      const service = new RemoteNotesService({ exec: rig.exec, loadConfig: async () => CONFIG, getSnapshot: () => snapshot, sync: async () => undefined });
      const mark = (thread: string, state: "open" | "done"): Promise<string> =>
        service.markThread({ host: "本地", workspaceId: ws, thread, state }).then((r) => (r.ok ? "ok" : r.failure));
      const calls = rig.calls();
      assert.equal(await mark("ffffffffffffffff", "done"), "not-found");
      assert.equal(await mark(root, "open"), "ok");
      assert.equal(rig.calls(), calls);
      const stranger = new RemoteNotesService({
        exec: rig.exec,
        loadConfig: async () => ({ ...CONFIG, hosts: [{ ...CONFIG.hosts[0]!, me: { id: JORDAN, name: "Jordan" } }] }),
        getSnapshot: () => ({ workspaces: [workspaceWith(ws, { me: JORDAN, notes })] }),
        sync: async () => undefined,
      });
      const refused = await stranger.markThread({ host: "本地", workspaceId: ws, thread: root, state: "done" });
      assert.equal(refused.ok ? "ok" : refused.failure, "not-allowed");
      assert.equal(rig.calls(), calls);
      assert.equal(await mark(root, "done"), "ok");
      const listed = (await listNotes(rig)).notes.items ?? [];
      assert.deepEqual([root, reply].map((id) => listed.find((n) => n.id === id)?.state), ["done", "done"]);
    });
  });

  test("快照旧了、助手那边已经不一样：按助手的拒绝回（名册里没有我了 → no-name；别人刚撤回 → not-found）", async () => {
    await withRig(async (rig, ws) => {
      const toMe = await post(rig, SAM, ws, ME, "马上被撤回");
      const raw = parseHelperNotes((await listNotes(rig)).notes, undefined);
      const snapshot: RemoteSnapshot = { workspaces: [workspaceWith(ws, { notes: workspaceNotes(raw, ws, workspaceWith(ws).notes.people, 0) })] };
      const service = new RemoteNotesService({ exec: rig.exec, loadConfig: async () => CONFIG, getSnapshot: () => snapshot, sync: async () => undefined });
      await helper(rig, "note-retract", { identityId: SAM, noteId: toMe });
      const gone = await service.update({ host: "本地", workspaceId: ws, noteId: toMe, action: "done" });
      assert.equal(gone.ok ? "ok" : gone.failure, "not-found");
      const stranger = new RemoteNotesService({
        exec: rig.exec,
        loadConfig: async () => ({ ...CONFIG, hosts: [{ ...CONFIG.hosts[0]!, me: { id: NOBODY, name: "X" } }] }),
        getSnapshot: () => ({ workspaces: [workspaceWith(ws, { me: NOBODY })] }),
        sync: async () => undefined,
      });
      const noName = await stranger.post({ host: "本地", workspaceId: ws, to: SAM, text: "x", about: null });
      assert.equal(noName.ok ? "ok" : noName.failure, "no-name");
    });
  });
});

describe("主进程：评论跟着关联走", { skip: POSIX_ONLY }, () => {
  const LINK = "lk-0123456789abcdef";
  const OTHER_LINK = "lk-fedcba9876543210";
  const OTHER_SESSION = "3f8fad5b-d9cb-469f-a165-70867728950e";
  const ANCHOR: NoteAnchor = { turn: 1, role: "assistant", text: "表放在 tables/ablation.md", before: "", after: "" };
  const linkConfig = (ws: string, pendingUnlink = false): RemoteConfig => ({
    ...CONFIG,
    links: [{ linkId: LINK, localWorkspaceId: "local-ws", computerId: "h1", cloudWorkspaceId: ws, cloudWorkspaceName: "测试工作区", ownerId: ME, linkedAt: 1, pendingUnlink }],
  });
  const noteOn = (id: string, about: string, link: string | undefined) => ({
    id,
    from: { id: SAM, name: "Sam" },
    to: { id: ME, name: "Alex" },
    text: "评论",
    at: 1,
    about,
    state: "open" as const,
    doneBy: null,
    doneAt: null,
    seen: false,
    anchor: ANCHOR,
    ...(link === undefined ? {} : { link }),
  });

  test("收回：只收这条关联、这几条会话上的", async () => {
    await withRig(async (rig, ws) => {
      const items = [
        noteOn("00000000000000a1", SESSION, LINK),
        noteOn("00000000000000a2", SESSION, OTHER_LINK),
        noteOn("00000000000000a3", OTHER_SESSION, LINK),
        noteOn("00000000000000a4", SESSION, undefined),
      ];
      const snapshot: RemoteSnapshot = { workspaces: [workspaceWith(ws, { notes: { ...workspaceWith(ws).notes, items } })] };
      const service = new RemoteNotesService({ exec: rig.exec, loadConfig: async () => linkConfig(ws), getSnapshot: () => snapshot, sync: async () => undefined });
      const one = await service.linkComments("local-ws", new Set([SESSION]));
      assert.deepEqual(one?.notes.map((n) => n.id), ["00000000000000a1"]);
      assert.equal(one?.me, ME);
      const all = await service.linkComments("local-ws", null);
      assert.deepEqual(all?.notes.map((n) => n.id), ["00000000000000a1", "00000000000000a3"]);
    });
  });

  test("正在停止共享（pendingUnlink）：不上传，也不连互联电脑", async () => {
    await withRig(async (rig, ws) => {
      const service = new RemoteNotesService({ exec: rig.exec, loadConfig: async () => linkConfig(ws, true), getSnapshot: () => null, sync: async () => undefined });
      const calls = rig.calls();
      const entry = { id: "00000000000000b1", sessionId: SESSION, by: null, text: "我的", at: 1, anchor: ANCHOR, state: "open" as const, doneAt: null };
      assert.equal(await service.importComments("local-ws", [entry]), false);
      assert.equal(rig.calls(), calls);
    });
  });
});

describe("主进程：读到的留言", () => {
  test("名字按名册现查：改名即变；被移除的人 name 为 null；时刻按钟差换到本机钟", () => {
    const host = parseHelperNotes(
      {
        sig: "1:2:3",
        items: [
          { id: "0123456789abcdef", ws: "ws-0123456789ab", from: SAM, to: "everyone", text: "a", about: null, at: 50_000, state: "done", doneBy: NOBODY, doneAt: 60_000 },
          { id: "fedcba9876543210", ws: "ws-0123456789ab", from: NOBODY, to: ME, text: "b", about: null, at: 40_000, state: "open", doneBy: null, doneAt: null },
          { id: "bad", ws: "ws-0123456789ab", from: SAM, to: ME, text: "c", about: null, at: 1, state: "open" },
          { id: "1111111111111111", ws: "ws-0123456789ab", from: SAM, to: ME, text: "  不是 trim 过的  ", about: null, at: 1, state: "open" },
        ],
        truncated: false,
      },
      undefined,
    );
    assert.equal(host.items.length, 2);
    const notes = workspaceNotes(host, "ws-0123456789ab", [{ id: SAM, name: "Sam（改了名）" }], 10_000);
    assert.equal(notes.items[0]?.from.name, "Sam（改了名）");
    assert.equal(notes.items[0]?.doneBy?.name, null);
    assert.equal(notes.items[0]?.at, 40_000);
    assert.equal(notes.items[1]?.from.name, null);
    assert.equal(notes.items[1]?.from.id, NOBODY);
    assert.deepEqual(workspaceNotes(host, "ws-ffffffffffff", [], 0).items, []);
    const withFormer = workspaceNotes(host, "ws-0123456789ab", [], 0, [{ id: SAM, name: "Sam Lee" }]);
    assert.equal(withFormer.items[0]?.from.name, "Sam Lee");
    assert.deepEqual(withFormer.people, []);
  });

  test("锚：合格的带上；不合格、没有 about、写给所有人的只丢锚，留言还在", () => {
    const anchor = { turn: 2, role: "assistant", text: "原文", before: "前", after: "后" };
    const base = { ws: "ws-0123456789ab", from: SAM, to: ME, text: "t", about: SESSION, at: 1, state: "open", doneBy: null, doneAt: null };
    const host = parseHelperNotes(
      {
        sig: "1:2:3",
        items: [
          { ...base, id: "0000000000000001", anchor },
          { ...base, id: "0000000000000002", anchor: { ...anchor, turn: 0 } },
          { ...base, id: "0000000000000003", anchor, about: null },
          { ...base, id: "0000000000000004", anchor, to: "everyone" },
          { ...base, id: "0000000000000005", anchor: { ...anchor, extra: "x" } },
        ],
        truncated: false,
      },
      undefined,
    );
    const notes = workspaceNotes(host, "ws-0123456789ab", [{ id: SAM, name: "Sam" }], 0);
    assert.deepEqual(
      notes.items.map((n) => [n.id, n.anchor ?? null]).sort(),
      [
        ["0000000000000001", anchor],
        ["0000000000000002", null],
        ["0000000000000003", null],
        ["0000000000000004", null],
        ["0000000000000005", anchor],
      ],
    );
  });

  test("删副本回执里挪开的评论：只认带锚、带关联的；缺一样的整条丢掉", () => {
    const anchor = { turn: 2, role: "assistant", text: "原文", before: "前", after: "后" };
    const base = { ws: "ws-0123456789ab", from: SAM, to: ME, text: "t", about: SESSION, at: 1, state: "open", doneBy: null, doneAt: null, anchor, link: "lk-0123456789abcdef" };
    const { anchor: _anchor, ...noAnchor } = base;
    const { link: _link, ...noLink } = base;
    const host = parseParkedNotes([
      { ...base, id: "0000000000000001" },
      { ...noAnchor, id: "0000000000000002" },
      { ...noLink, id: "0000000000000003" },
      "x",
    ]);
    assert.deepEqual(
      host.items.map((n) => n.id),
      ["0000000000000001"],
    );
    assert.deepEqual(parseParkedNotes(undefined).items, []);
  });

  test("unchanged：指纹对得上沿用手上那份；对不上当空的、清掉指纹（下次必回全量）", () => {
    const previous = parseHelperNotes({ sig: "1:2:3", items: [], truncated: true }, undefined);
    assert.equal(parseHelperNotes({ sig: "1:2:3", unchanged: true }, previous), previous);
    const empty = { sig: "", items: [], truncated: false };
    assert.deepEqual(parseHelperNotes({ sig: "9:9:9", unchanged: true }, previous), empty);
    assert.deepEqual(parseHelperNotes(null, previous), empty);
  });
});

describe("主进程：看过记在本机", () => {
  test("按互联电脑与身份分、原子写、重启后还在、有界", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-notes-seen-test-"));
    try {
      const path = join(dir, "remote-notes-seen.json");
      const store = new NotesSeenStore(path);
      await store.load();
      assert.equal(await store.mark(seenKey("h1", ME), ["0123456789abcdef"]), true);
      assert.equal(await store.mark(seenKey("h1", ME), ["0123456789abcdef"]), false);
      assert.equal(store.has(seenKey("h1", ME), "0123456789abcdef"), true);
      assert.equal(store.has(seenKey("h2", ME), "0123456789abcdef"), false);
      assert.equal(store.has(seenKey("h1", SAM), "0123456789abcdef"), false);
      if (NO_PERMISSION_BITS === false) assert.equal((await stat(path)).mode & 0o777, 0o600);
      const reopened = new NotesSeenStore(path);
      await reopened.load();
      assert.equal(reopened.has(seenKey("h1", ME), "0123456789abcdef"), true);
      // 有界：每份至多 2000 条（旧的先丢），至多 64 份
      const many = Array.from({ length: 2100 }, (_, i) => i.toString(16).padStart(16, "0"));
      await reopened.mark(seenKey("h1", ME), many);
      assert.equal(reopened.has(seenKey("h1", ME), many[0]!), false);
      assert.equal(reopened.has(seenKey("h1", ME), many[2099]!), true);
      for (let i = 0; i < 70; i += 1) await reopened.mark(seenKey(`k${i}`, ME), ["0123456789abcdef"]);
      const saved = JSON.parse(await readFile(path, "utf8")) as { seen: Record<string, string[]> };
      assert.equal(Object.keys(saved.seen).length, 64);
      assert.equal(saved.seen[seenKey("h1", ME)], undefined);
      await writeFile(path, "{坏", "utf8");
      const broken = new NotesSeenStore(path);
      await broken.load();
      assert.equal(broken.has(seenKey("k69", ME), "0123456789abcdef"), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("RemoteService：同步回来的留言盖上看过；标看过只写本机、推一次；别人的工作区 / 没起名的不记", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-notes-seen-test-"));
    try {
      const note = { id: "0123456789abcdef", ws: "ws-0123456789ab", from: SAM, to: ME, text: "看我", about: null, at: 1, state: "open", doneBy: null, doneAt: null };
      let listCalls = 0;
      const sentSigs: unknown[] = [];
      const exec: SshExecutor = async (request) => {
        if (request.command.startsWith("test -f")) return { code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null };
        listCalls += 1;
        const sig = helperRequestOf(request)?.args.notesSig;
        sentSigs.push(sig);
        const notes = sig === "1:2:3" ? { sig: "1:2:3", unchanged: true } : { sig: "1:2:3", items: [note], truncated: false };
        const data = {
          workspaces: [{ id: "ws-0123456789ab", dir: "/proj", name: "p", missing: false, sessions: [], mirrors: [] }],
          me: { id: ME, name: "Alex" },
          now: 1,
          people: [
            { id: ME, name: "Alex" },
            { id: SAM, name: "Sam" },
          ],
          notes,
        };
        return { code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null };
      };
      const service = new RemoteService({
        configPath: join(dir, "remote.json"),
        exec,
        now: () => 1,
        loadConfig: async () => CONFIG,
      });
      const pushed: (RemoteSnapshot | null)[] = [];
      service.subscribe({}, (snapshot) => pushed.push(snapshot));
      const first = await service.sync();
      assert.equal(first?.workspaces[0]?.notes.items[0]?.seen, false);
      await service.markNotesSeen({ host: "本地", workspaceId: "ws-0123456789ab", noteIds: ["0123456789abcdef", "ffffffffffffffff"] });
      assert.equal(service.currentSnapshot?.workspaces[0]?.notes.items[0]?.seen, true);
      assert.equal(pushed.at(-1)?.workspaces[0]?.notes.items[0]?.seen, true);
      const saved = JSON.parse(await readFile(join(dir, "remote-notes-seen.json"), "utf8")) as { seen: Record<string, string[]> };
      assert.deepEqual(saved.seen[seenKey("h1", ME)], ["0123456789abcdef"]);
      const second = await service.sync();
      assert.equal(sentSigs.at(-1), "1:2:3");
      assert.equal(second?.workspaces[0]?.notes.items[0]?.seen, true);
      assert.equal(second?.workspaces[0]?.notes.items[0]?.text, "看我");
      assert.ok(listCalls >= 2);
      await service.markNotesSeen({ host: "本地", workspaceId: "ws-ffffffffffff", noteIds: ["0123456789abcdef"] });
      service.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("withSeen：没起名的工作区全算没看过", () => {
    const store = new NotesSeenStore("/nonexistent/never-written.json");
    const workspace = workspaceWith("ws-0123456789ab", {
      me: null,
      notes: { ...workspaceWith("ws-0123456789ab").notes, items: [{ id: "0123456789abcdef", from: { id: SAM, name: "Sam" }, to: "everyone", text: "a", at: 1, about: null, state: "open", doneBy: null, doneAt: null, seen: true }] },
    });
    const out = withSeen({ workspaces: [workspace] }, CONFIG, store);
    assert.equal(out.workspaces[0]?.notes.items[0]?.seen, false);
  });
});
