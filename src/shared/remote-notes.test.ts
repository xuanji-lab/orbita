import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NOTE_ANCHOR_CONTEXT_MAX,
  NOTE_ANCHOR_TEXT_MAX,
  NOTE_SEEN_MAX_IDS,
  NOTE_TEXT_MAX,
  commentBlockOf,
  isNoteAnchor,
  isRemoteNotePostArgs,
  isRemoteNoteUpdateArgs,
  isRemoteNotesSeenArgs,
  noteActionAllowed,
  noteTextProblem,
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

  it("带锚的留言必须关于一条会话、写给一个人", () => {
    const comment = { ...post, about, anchor };
    strictEqual(isRemoteNotePostArgs(comment), true);
    strictEqual(isRemoteNotePostArgs({ ...comment, about: null }), false);
    strictEqual(isRemoteNotePostArgs({ ...comment, to: "everyone" }), false);
    strictEqual(isRemoteNotePostArgs({ ...comment, anchor: { ...anchor, turn: -1 } }), false);
    strictEqual(isRemoteNotePostArgs({ ...comment, anchor: "第 3 轮" }), false);
  });

  it("不带锚的留言照旧（锚是加出来的可选字段）", () => {
    strictEqual(isRemoteNotePostArgs({ ...post, about }), true);
    strictEqual(isRemoteNotePostArgs({ ...post, to: "everyone" }), true);
  });
});

describe("一条会话上能不能写意见", () => {
  const workspace = { me: ME, notes: { people: [{ id: ME, name: "我" }, { id: SAM, name: "Sam Lee" }] } };
  const sam = { author: { id: SAM, name: "Sam Lee" } };

  it("队友署名、还在名册里的会话：写得了", () => {
    strictEqual(commentBlockOf(workspace, sam), null);
  });

  it("没起名、副本、未署名、我自己的、主人已不在名册：各有原因", () => {
    strictEqual(commentBlockOf({ ...workspace, me: null }, sam), "no-name");
    strictEqual(commentBlockOf(workspace, { ...sam, origin: { kind: "mirror", linkId: "x", syncedAt: 0, ownerOnline: true, readable: true } }), "mirror");
    strictEqual(commentBlockOf(workspace, { author: null }), "unsigned");
    strictEqual(commentBlockOf(workspace, { author: { id: ME, name: "我" } }), "own");
    strictEqual(commentBlockOf(workspace, { author: { id: JORDAN, name: "jordan" } }), "owner-gone");
  });
});
