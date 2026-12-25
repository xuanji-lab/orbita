import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { isLocalCommentPostArgs, isLocalCommentRetractArgs, isLocalThreadMarkArgs, parseLocalComment } from "./local-comments.ts";

const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const anchor = { turn: 1, role: "assistant", text: "表放在 tables/ablation.md", before: "", after: "" };

describe("只有我看得到的评论：IPC 入参与读盘", () => {
  it("写：带锚是新开一串，带 thread 是回复，二者恰有其一", () => {
    strictEqual(isLocalCommentPostArgs({ sessionId: SESSION, text: "先记一笔", anchor }), true);
    strictEqual(isLocalCommentPostArgs({ sessionId: SESSION, text: "回复", thread: "0123456789abcdef", re: "0123456789abcdef" }), true);
    strictEqual(isLocalCommentPostArgs({ sessionId: SESSION, text: "x", anchor, thread: "0123456789abcdef" }), false);
    strictEqual(isLocalCommentPostArgs({ sessionId: SESSION, text: "x" }), false);
    strictEqual(isLocalCommentPostArgs({ sessionId: "s1", text: "x", anchor }), false);
    strictEqual(isLocalCommentPostArgs({ sessionId: SESSION, text: " ", anchor }), false);
  });

  it("撤回、标整串：id 形状与状态", () => {
    strictEqual(isLocalCommentRetractArgs({ sessionId: SESSION, id: "0123456789abcdef" }), true);
    strictEqual(isLocalCommentRetractArgs({ sessionId: SESSION, id: "x" }), false);
    strictEqual(isLocalThreadMarkArgs({ sessionId: SESSION, thread: "0123456789abcdef", state: "done" }), true);
    strictEqual(isLocalThreadMarkArgs({ sessionId: SESSION, thread: "0123456789abcdef", state: "retract" }), false);
  });

  it("读盘：形状不对的整条丢；完成却没有时间的当没完成；抄来的那条名字可以是 null", () => {
    const good = { id: "0123456789abcdef", sessionId: SESSION, by: null, text: "批注", at: 5, anchor, state: "done", doneAt: 9 };
    strictEqual(parseLocalComment(good)?.state, "done");
    strictEqual(parseLocalComment({ ...good, doneAt: null })?.state, "open");
    strictEqual(parseLocalComment({ ...good, by: { name: null } })?.by?.name, null);
    strictEqual(parseLocalComment({ ...good, by: { name: "" } }), null);
    strictEqual(parseLocalComment({ ...good, text: " 批注" }), null);
    strictEqual(parseLocalComment({ ...good, anchor: { ...anchor, turn: 0 } }), null);
    strictEqual(parseLocalComment({ ...good, thread: "x" }), null);
    strictEqual(parseLocalComment({ ...good, by: undefined }), null);
  });
});
