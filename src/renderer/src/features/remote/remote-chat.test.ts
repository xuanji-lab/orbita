import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteAuthor, RemoteReadResult } from "@shared/remote-sessions";
import { authorLabelOf, EMPTY_REMOTE_CHAT, mergeRemoteRead, remoteComposerState, transcriptWithPartial } from "./remote-chat.ts";

const ME: RemoteAuthor = { id: "me@x", name: "我", device: "MacBook Air", verified: true };
const BEI: RemoteAuthor = { id: "bei@x", name: "Sam Lee", device: "MacBook Pro", verified: true };
const user = (id: string, text: string): TranscriptItem => ({ id, role: "user", content: [{ type: "text", text }], timestamp: 1 });
const ok = (over: Partial<Extract<RemoteReadResult, { ok: true }>>): RemoteReadResult => ({
  ok: true,
  records: [],
  authors: [],
  reset: false,
  cursor: "0",
  turn: null,
  ...over,
});

describe("mergeRemoteRead", () => {
  it("reset 整份替换，增量接在后面，同 id 原地覆盖", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, records: [user("a", "1"), user("b", "2")], cursor: "2" }));
    data = mergeRemoteRead(data, ok({ records: [user("b", "2+"), user("c", "3")], cursor: "3" }));
    deepStrictEqual(data.records.map((r) => (r.role === "user" && r.content[0]?.type === "text" ? r.content[0].text : "")), ["1", "2+", "3"]);
    strictEqual(data.cursor, "3");
    strictEqual(data.loading, false);
    data = mergeRemoteRead(data, ok({ reset: true, records: [user("z", "new")] }));
    strictEqual(data.records.length, 1);
  });

  it("读失败只记原因，已经看到的记录不清空；下一次读成功清掉失败", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, records: [user("a", "1")] }));
    data = mergeRemoteRead(data, { ok: false, failure: "offline", detail: "timeout" });
    strictEqual(data.records.length, 1);
    strictEqual(data.failure?.failure, "offline");
    data = mergeRemoteRead(data, ok({}));
    strictEqual(data.failure, null);
  });

  it("署名累积，reset 时重来；fixture 与 turnFailure 照搬", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, authors: [{ recordId: "a", author: BEI }], fixture: true }));
    data = mergeRemoteRead(data, ok({ authors: [{ recordId: "b", author: null }], turnFailure: { turnId: "t", code: "auth", detail: "x" } }));
    strictEqual(data.authors.get("a"), BEI);
    strictEqual(data.authors.get("b"), null);
    strictEqual(data.turnFailure?.code, "auth");
    strictEqual(data.fixture, false);
  });
});

describe("remoteComposerState", () => {
  it("没有回合能发；我的回合 = mine；别人或命令行的 = other；读失败 = blocked", () => {
    const base = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true }));
    strictEqual(remoteComposerState(base, ME.id).kind, "ready");
    strictEqual(remoteComposerState({ ...base, turn: { turnId: "t", by: ME, startedAt: 0 } }, ME.id).kind, "mine");
    strictEqual(remoteComposerState({ ...base, turn: { turnId: "t", by: BEI, startedAt: 0 } }, ME.id).kind, "other");
    strictEqual(remoteComposerState({ ...base, turn: { turnId: "t", by: null, startedAt: 0 } }, ME.id).kind, "other");
    strictEqual(remoteComposerState({ ...base, failure: { failure: "unreadable", detail: "" } }, ME.id).kind, "blocked");
  });
});

describe("authorLabelOf", () => {
  it("我不标、没署名不标，别人写名字（有设备名带上）", () => {
    strictEqual(authorLabelOf(ME, ME.id), null);
    strictEqual(authorLabelOf(null, ME.id), null);
    strictEqual(authorLabelOf(BEI, ME.id), "Sam Lee · MacBook Pro");
    strictEqual(authorLabelOf({ ...BEI, device: "" }, ME.id), "Sam Lee");
  });
});

describe("partial（正在写的那段）", () => {
  const done = (id: string, text: string): TranscriptItem => ({
    id,
    role: "assistant",
    content: [{ type: "text", text }],
    model: { provider: "anthropic", id: "claude-opus" },
    timestamp: 5,
    status: "complete",
    stopReason: "stop",
  });

  it("装成最后一条 streaming 的 assistant：先思考后正文，模型沿用最近一条回答的", () => {
    const out = transcriptWithPartial([user("u", "q"), done("a", "旧")], { turnId: "t", text: "新的一段", thinking: "想一下" });
    strictEqual(out.length, 3);
    const last = out[2];
    strictEqual(last?.role === "assistant" && last.status, "streaming");
    deepStrictEqual(last?.role === "assistant" ? last.content.map((b) => b.type) : [], ["thinking", "text"]);
    strictEqual(last?.role === "assistant" ? last.model.id : "", "claude-opus");
  });

  it("正在写那条的时间不早于回合开始（提问还没落进记录时不借很久以前的旧回答）", () => {
    const old = { ...done("a", "旧回答"), timestamp: 1_000 };
    const out = transcriptWithPartial([user("u", "q"), old], { turnId: "t", text: "新", thinking: "" }, 90_000);
    strictEqual(out.at(-1)?.timestamp, 90_000);
    const asked = { ...user("u2", "这一轮的提问"), timestamp: 95_000 };
    strictEqual(transcriptWithPartial([asked], { turnId: "t", text: "新", thinking: "" }, 90_000).at(-1)?.timestamp, 95_000);
  });

  it("没有 partial / 空 partial 原样返回", () => {
    const records = [user("u", "q")];
    strictEqual(transcriptWithPartial(records, null), records);
    strictEqual(transcriptWithPartial(records, { turnId: "t", text: "", thinking: "" }), records);
  });

  it("最后一条记录已经是这段话（数据源慢一拍没清 partial）：不画第二遍", () => {
    const records = [user("u", "q"), done("a", "整段已经落盘的话")];
    strictEqual(transcriptWithPartial(records, { turnId: "t", text: "整段已经落", thinking: "" }), records);
  });

  it("id 随记录条数变：一段落成记录后，下一段是新的一条", () => {
    const a = transcriptWithPartial([user("u", "q")], { turnId: "t", text: "第一段", thinking: "" });
    const b = transcriptWithPartial([user("u", "q"), done("x", "第一段")], { turnId: "t", text: "第二", thinking: "" });
    strictEqual(a.at(-1)?.id === b.at(-1)?.id, false);
  });

  it("merge：partial 照搬；读失败清掉 partial、fixture 标记保留", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, fixture: true, partial: { turnId: "t", text: "写", thinking: "" } }));
    strictEqual(data.partial?.text, "写");
    data = mergeRemoteRead(data, { ok: false, failure: "offline", detail: "x" });
    strictEqual(data.partial, null);
    strictEqual(data.fixture, true);
    strictEqual(mergeRemoteRead(EMPTY_REMOTE_CHAT, { ok: false, failure: "offline", detail: "x", fixture: true }).fixture, true);
  });
});
