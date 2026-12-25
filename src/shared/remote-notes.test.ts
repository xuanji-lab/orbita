import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NOTE_ANCHOR_CONTEXT_MAX,
  NOTE_ANCHOR_TEXT_MAX,
  NOTE_SEEN_MAX_IDS,
  NOTE_TEXT_MAX,
  commentBlockOf,
  commentNotifies,
  commentThreads,
  isNoteAnchor,
  isRemoteCommentPostArgs,
  isRemoteThreadMarkArgs,
  isRemoteNotePostArgs,
  isRemoteNoteUpdateArgs,
  isRemoteNotesSeenArgs,
  noteActionAllowed,
  noteTextProblem,
  threadMayMark,
  type RemoteNote,
} from "./remote-notes.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const JORDAN = "c".repeat(32);
const post = { host: "gpubox", workspaceId: "ws-0123456789ab", to: SAM, text: "消融我来跑", about: null };

describe("留言正文（与互联电脑上的助手同一条）", () => {
  it("去首尾空白后 1–2000 个字符，按码点数（emoji 算一个）", () => {
    strictEqual(noteTextProblem("  \n "), "empty");
    strictEqual(noteTextProblem("﻿"), "empty");
    strictEqual(noteTextProblem("x".repeat(NOTE_TEXT_MAX)), null);
    strictEqual(noteTextProblem(`  ${"x".repeat(NOTE_TEXT_MAX)}  `), null);
    strictEqual(noteTextProblem("x".repeat(NOTE_TEXT_MAX + 1)), "too-long");
    strictEqual(noteTextProblem("\u{1F600}".repeat(NOTE_TEXT_MAX)), null);
  });

  it("换行与制表符可以；回车、其他控制字符、落单的代理项、改写方向的控制符不行", () => {
    strictEqual(noteTextProblem("第一行\n\t第二行"), null);
    strictEqual(noteTextProblem("a\r\nb"), "bad-char");
    strictEqual(noteTextProblem("a\u0000b"), "bad-char");
    strictEqual(noteTextProblem("a\u0085b"), "bad-char");
    strictEqual(noteTextProblem("a\ud800b"), "bad-char");
    strictEqual(noteTextProblem("a‮b"), "bad-char");
    strictEqual(noteTextProblem("a⁧b"), "bad-char");
  });
});

describe("谁能改一条留言", () => {
  const note = (from: string, to: string | "everyone", state: "open" | "done" = "open"): Pick<RemoteNote, "from" | "to" | "state"> => ({
    from: { id: from, name: null },
    to: to === "everyone" ? "everyone" : { id: to, name: null },
    state,
  });

  it("撤回只有作者", () => {
    strictEqual(noteActionAllowed(note(ME, SAM), ME, "retract"), true);
    strictEqual(noteActionAllowed(note(SAM, ME), ME, "retract"), false);
    strictEqual(noteActionAllowed(note(SAM, "everyone"), ME, "retract"), false);
  });

  it("标完成 / 重新打开：作者与收件人可以，旁人不行；写给所有人的谁都行", () => {
    strictEqual(noteActionAllowed(note(ME, SAM), ME, "done"), true);
    strictEqual(noteActionAllowed(note(SAM, ME), ME, "done"), true);
    strictEqual(noteActionAllowed(note(SAM, JORDAN), ME, "done"), false);
    strictEqual(noteActionAllowed(note(SAM, JORDAN, "done"), ME, "reopen"), false);
    strictEqual(noteActionAllowed(note(SAM, "everyone"), ME, "done"), true);
    strictEqual(noteActionAllowed(note(SAM, "everyone", "done"), JORDAN, "reopen"), true);
  });

  it("只管权限、不管状态：旁人对已完成的也不能重新打开", () => {
    strictEqual(noteActionAllowed(note(SAM, ME, "done"), ME, "done"), true);
    strictEqual(noteActionAllowed(note(SAM, JORDAN, "done"), ME, "reopen"), false);
  });
});

describe("留言的 IPC 入参校验", () => {
  it("发：收件人是身份 id 或 everyone，about 是 UUID 或 null，正文过同一条校验", () => {
    strictEqual(isRemoteNotePostArgs(post), true);
    strictEqual(isRemoteNotePostArgs({ ...post, to: "everyone" }), true);
    strictEqual(isRemoteNotePostArgs({ ...post, about: "0f8fad5b-d9cb-469f-a165-70867728950e" }), true);
    strictEqual(isRemoteNotePostArgs({ ...post, about: undefined }), false);
    strictEqual(isRemoteNotePostArgs({ ...post, about: "../x" }), false);
    strictEqual(isRemoteNotePostArgs({ ...post, to: "Sam Lee" }), false);
    strictEqual(isRemoteNotePostArgs({ ...post, text: " " }), false);
    strictEqual(isRemoteNotePostArgs({ ...post, text: "x".repeat(NOTE_TEXT_MAX + 1) }), false);
    strictEqual(isRemoteNotePostArgs({ ...post, workspaceId: "../ws" }), false);
    strictEqual(isRemoteNotePostArgs({ ...post, host: "" }), false);
  });

  it("改：留言 id 是 16 位十六进制，动作只有三种", () => {
    const update = { host: "gpubox", workspaceId: "ws-0123456789ab", noteId: "0123456789abcdef", action: "done" };
    strictEqual(isRemoteNoteUpdateArgs(update), true);
    strictEqual(isRemoteNoteUpdateArgs({ ...update, action: "retract" }), true);
    strictEqual(isRemoteNoteUpdateArgs({ ...update, action: "delete" }), false);
    strictEqual(isRemoteNoteUpdateArgs({ ...update, noteId: "0123456789ABCDEF" }), false);
  });

  it("看过：id 列表有上限", () => {
    const seen = { host: "gpubox", workspaceId: "ws-0123456789ab", noteIds: ["0123456789abcdef"] };
    strictEqual(isRemoteNotesSeenArgs(seen), true);
    strictEqual(isRemoteNotesSeenArgs({ ...seen, noteIds: [] }), true);
    strictEqual(isRemoteNotesSeenArgs({ ...seen, noteIds: ["x"] }), false);
    strictEqual(isRemoteNotesSeenArgs({ ...seen, noteIds: Array.from({ length: NOTE_SEEN_MAX_IDS + 1 }, () => "0123456789abcdef") }), false);
  });
});

describe("意见的锚（与互联电脑上助手的 clean_note_anchor 同一条）", () => {
  const anchor = { turn: 3, role: "assistant", text: "建议用 1% 分位作阈值", before: "这样不依赖", after: "。" };
  const about = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("轮号是 1 起的整数，角色只有两种，原文非空", () => {
    strictEqual(isNoteAnchor(anchor), true);
    strictEqual(isNoteAnchor({ ...anchor, before: "", after: "" }), true);
    strictEqual(isNoteAnchor({ ...anchor, turn: 0 }), false);
    strictEqual(isNoteAnchor({ ...anchor, turn: 1.5 }), false);
    strictEqual(isNoteAnchor({ ...anchor, turn: "3" }), false);
    strictEqual(isNoteAnchor({ ...anchor, role: "tool" }), false);
    strictEqual(isNoteAnchor({ ...anchor, text: "  \n" }), false);
    strictEqual(isNoteAnchor({ ...anchor, after: undefined }), false);
    strictEqual(isNoteAnchor(null), false);
  });

  it("每个字段都有界，按码点数；控制字符与改写方向的字符不行", () => {
    strictEqual(isNoteAnchor({ ...anchor, text: "\u{1F600}".repeat(NOTE_ANCHOR_TEXT_MAX) }), true);
    strictEqual(isNoteAnchor({ ...anchor, text: "x".repeat(NOTE_ANCHOR_TEXT_MAX + 1) }), false);
    strictEqual(isNoteAnchor({ ...anchor, before: "x".repeat(NOTE_ANCHOR_CONTEXT_MAX) }), true);
    strictEqual(isNoteAnchor({ ...anchor, before: "x".repeat(NOTE_ANCHOR_CONTEXT_MAX + 1) }), false);
    strictEqual(isNoteAnchor({ ...anchor, after: "y".repeat(NOTE_ANCHOR_CONTEXT_MAX + 1) }), false);
    strictEqual(isNoteAnchor({ ...anchor, text: "a\rb" }), false);
    strictEqual(isNoteAnchor({ ...anchor, after: "a\u202eb" }), false);
    strictEqual(isNoteAnchor({ ...anchor, before: "a\nb\tc" }), true);
  });

  it("留言不再带锚：评论走 comment-post", () => {
    strictEqual(isRemoteNotePostArgs({ ...post, about, anchor }), false);
  });

  it("评论：带锚是新开一串，带 thread 是回复，二者恰有其一；不传收件人", () => {
    const comment = { host: "gpubox", workspaceId: "ws-0123456789ab", about, text: "这里有点强", anchor };
    strictEqual(isRemoteCommentPostArgs(comment), true);
    strictEqual(isRemoteCommentPostArgs({ ...comment, link: "lk-0123456789abcdef" }), true);
    strictEqual(isRemoteCommentPostArgs({ ...comment, link: "mirror" }), false);
    strictEqual(isRemoteCommentPostArgs({ ...comment, about: null }), false);
    strictEqual(isRemoteCommentPostArgs({ ...comment, anchor: { ...anchor, turn: -1 } }), false);
    strictEqual(isRemoteCommentPostArgs({ ...comment, thread: "0123456789abcdef" }), false);
    const { anchor: _anchor, ...bare } = comment;
    strictEqual(isRemoteCommentPostArgs(bare), false);
    strictEqual(isRemoteCommentPostArgs({ ...bare, thread: "0123456789abcdef" }), true);
    strictEqual(isRemoteCommentPostArgs({ ...bare, thread: "0123456789abcdef", re: "fedcba9876543210" }), true);
    strictEqual(isRemoteCommentPostArgs({ ...bare, thread: "0123456789abcdef", re: "x" }), false);
    strictEqual(isRemoteCommentPostArgs({ ...bare, thread: "0123456789abcdef", text: " " }), false);
  });

  it("标一整串：thread 是留言 id，状态只有两种", () => {
    const mark = { host: "gpubox", workspaceId: "ws-0123456789ab", thread: "0123456789abcdef", state: "done" };
    strictEqual(isRemoteThreadMarkArgs(mark), true);
    strictEqual(isRemoteThreadMarkArgs({ ...mark, state: "retract" }), false);
    strictEqual(isRemoteThreadMarkArgs({ ...mark, thread: "x" }), false);
  });

  it("不带锚的留言照旧（锚是加出来的可选字段）", () => {
    strictEqual(isRemoteNotePostArgs({ ...post, about }), true);
    strictEqual(isRemoteNotePostArgs({ ...post, to: "everyone" }), true);
  });
});

describe("一条会话上能不能写评论", () => {
  const workspace = { me: ME, notes: { people: [{ id: ME, name: "我" }, { id: SAM, name: "Sam Lee" }] } };
  const sam = { author: { id: SAM, name: "Sam Lee" } };

  it("队友署名、还在名册里的会话：写得了；我自己的也写得了", () => {
    strictEqual(commentBlockOf(workspace, sam), null);
    strictEqual(commentBlockOf(workspace, { author: { id: ME, name: "我" } }), null);
  });

  it("没起名、未署名、主人已不在名册：各有原因", () => {
    strictEqual(commentBlockOf({ ...workspace, me: null }, sam), "no-name");
    strictEqual(commentBlockOf(workspace, { author: null }), "unsigned");
    strictEqual(commentBlockOf(workspace, { author: { id: JORDAN, name: "jordan" } }), "owner-gone");
  });
});

describe("评论串：第一条加按时间平铺的回复", () => {
  const about = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const anchor = { turn: 3, role: "assistant" as const, text: "建议用 1% 分位作阈值", before: "", after: "" };
  let seq = 0;
  const note = (over: Partial<RemoteNote>): RemoteNote => ({
    id: (seq++).toString(16).padStart(16, "0"),
    from: { id: SAM, name: "Sam Lee" },
    to: { id: ME, name: "我" },
    text: "评论",
    at: 100,
    about,
    state: "open",
    doneBy: null,
    doneAt: null,
    seen: false,
    anchor,
    ...over,
  });
  const root = note({ at: 10 });
  const mine = note({ from: { id: ME, name: "我" }, to: { id: SAM, name: "Sam Lee" }, at: 20, thread: root.id, re: root.id });
  const jordan = note({ from: { id: JORDAN, name: "jordan" }, at: 30, thread: root.id, re: mine.id });

  it("按 thread 归串，串内从旧到新；串按第一条的时间排", () => {
    const other = note({ at: 5, anchor: { ...anchor, text: "另一段" } });
    const threads = commentThreads([jordan, root, other, mine], about, undefined);
    strictEqual(threads.map((thread) => thread.id).join(","), [other.id, root.id].join(","));
    strictEqual(threads[1]?.entries.map((entry) => entry.id).join(","), [root.id, mine.id, jordan.id].join(","));
    strictEqual(threads[1]?.root?.id, root.id);
  });

  it("只收这条会话、带锚、同一个 link 的：镜像上的评论不混进同 id 的会话", () => {
    const mirrored = note({ link: "lk-0123456789abcdef" });
    const plain = note({ anchor: undefined });
    const elsewhere = note({ about: "1f8fad5b-d9cb-469f-a165-70867728950e" });
    strictEqual(commentThreads([root, mirrored, plain, elsewhere], about, undefined).map((t) => t.id).join(","), root.id);
    strictEqual(commentThreads([root, mirrored], about, "lk-0123456789abcdef").map((t) => t.id).join(","), mirrored.id);
  });

  it("第一条撤回了：回复还在，root 是 null，锚取最早那条回复的", () => {
    const [thread] = commentThreads([mine, jordan], about, undefined);
    strictEqual(thread?.root, null);
    strictEqual(thread?.entries.length, 2);
    strictEqual(thread?.anchor.text, anchor.text);
  });

  it("串的完成状态跟第一条", () => {
    const done = { ...root, state: "done" as const, doneBy: { id: ME, name: "我" }, doneAt: 50 };
    const [thread] = commentThreads([done, mine], about, undefined);
    strictEqual(thread?.state, "done");
    strictEqual(thread?.doneBy?.id, ME);
  });

  it("谁能标整串：在串里写过的、第一条写给的；旁人不行", () => {
    const [thread] = commentThreads([root, mine], about, undefined);
    if (thread === undefined) throw new Error("no thread");
    strictEqual(threadMayMark(thread, ME), true);
    strictEqual(threadMayMark(thread, SAM), true);
    strictEqual(threadMayMark(thread, JORDAN), false);
  });

  it("提醒：新开的提醒会话主人；回复提醒主人与之前在串里写过的人；自己写的、已完成的不提醒", () => {
    const [thread] = commentThreads([root, mine, jordan], about, undefined);
    if (thread === undefined) throw new Error("no thread");
    strictEqual(commentNotifies(thread, root, ME), true);
    strictEqual(commentNotifies(thread, root, JORDAN), false);
    strictEqual(commentNotifies(thread, mine, ME), false);
    strictEqual(commentNotifies(thread, mine, SAM), true);
    strictEqual(commentNotifies(thread, jordan, ME), true);
    strictEqual(commentNotifies(thread, jordan, SAM), true);
    const later = note({ from: { id: ME, name: "我" }, to: { id: SAM, name: "Sam Lee" }, at: 40, thread: root.id });
    const [withLater] = commentThreads([root, later], about, undefined);
    if (withLater === undefined) throw new Error("no thread");
    strictEqual(commentNotifies(withLater, later, JORDAN), false);
    strictEqual(commentNotifies({ ...thread, state: "done" }, jordan, ME), false);
  });
});
