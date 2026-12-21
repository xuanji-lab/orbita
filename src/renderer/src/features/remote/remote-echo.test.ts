/**
 * 刚发出去的那句（remote-echo.ts）：发话成功到云电脑记录里有它之间一直画着、只有一份、位置不动；运行态马上出来；
 * 这一轮结束了记录里始终没有它就说没送达；离开再回来还在。读结果的形状照 fixture（同真实一支）：
 * 发话成功后先是回合在跑、记录里还没有那一行，过几秒那一行与开场在写的回复一起出现。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteReadResult } from "@shared/remote-sessions";
import { splitRecords } from "../chat/session-states.ts";
import { EMPTY_REMOTE_CHAT, mergeRemoteRead, remoteComposerState, transcriptWithPartial, type RemoteChatData } from "./remote-chat.ts";
import { ECHO_GRACE_MS, echoOf, echoPhase, itemsWithEcho, observeEcho, setEchoOf, startEcho, turnWithEcho, type RemoteEcho } from "./remote-echo.ts";

const ME = { id: "a".repeat(32), name: "我" };
const T0 = 1_000_000;
const user = (id: string, text: string, at = T0): TranscriptItem => ({ id, role: "user", content: [{ type: "text", text }], timestamp: at });
const reply = (id: string, text: string): TranscriptItem => ({
  id,
  role: "assistant",
  content: [{ type: "text", text }],
  model: { provider: "anthropic", id: "claude-opus-4-5" },
  timestamp: T0,
  status: "complete",
  stopReason: "stop",
});
const HISTORY = [user("u0", "整理附录 B 的引理编号"), reply("a0", "好的，已处理。")];
const read = (records: TranscriptItem[], turn: { turnId: string } | null, extra: Partial<Extract<RemoteReadResult, { ok: true }>> = {}): RemoteReadResult => ({
  ok: true,
  records,
  authors: [],
  reset: true,
  cursor: String(records.length),
  turn: turn === null ? null : { ...turn, by: ME, startedAt: T0 },
  turnFailure: null,
  ...extra,
});
const TURN = { turnId: "0123456789ab" };

/** RemoteChat 画出来的样子：往来消息（含那句与正在写的回复）、运行态 */
function view(data: RemoteChatData, echo: RemoteEcho | null, now: number): { users: string[]; ids: string[]; running: string | null; phase: string | null } {
  const phase = echo === null ? null : echoPhase(echo, data, now);
  const turn = turnWithEcho(data, echo, phase);
  const items = transcriptWithPartial(itemsWithEcho(splitRecords(data.records).items, echo, phase), data.partial, turn?.startedAt ?? null);
  const composer = remoteComposerState({ ...data, turn }, false);
  return {
    users: items.flatMap((item) => (item.role === "user" && item.content[0]?.type === "text" ? [item.content[0].text] : [])),
    ids: items.map((item) => item.id),
    running: composer.kind === "mine" ? composer.turn.turnId : null,
    phase,
  };
}

const send = (data: RemoteChatData, text: string, turnId = TURN.turnId, now = T0): RemoteEcho =>
  startEcho(data, { turnId, text }, now);

describe("发出去到落进记录的空档（A1 / A2 / A3）", () => {
  test("发话成功那一刻起就画在最后、运行态用发话回的回合 id；记录里有了就换成真记录，同一个位置、只有一份", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    let echo: RemoteEcho | null = send(data, "把引理编号按出现顺序重排");
    // 发话回来之后、下一次读还没回来：记录里没有它，云电脑也还没说在跑
    let shown = view(data, echo, T0 + 10);
    assert.deepEqual(shown.users, ["整理附录 B 的引理编号", "把引理编号按出现顺序重排"]);
    assert.equal(shown.running, TURN.turnId);
    const at = shown.ids.length - 1;
    // 重看：回合在跑，记录里还是没有那一行（claude -p 还在起）
    data = mergeRemoteRead(data, read(HISTORY, TURN));
    echo = observeEcho(echo, data);
    assert.equal(echo.seenRunning, true);
    shown = view(data, echo, T0 + 1_500);
    assert.deepEqual(shown.users, ["整理附录 B 的引理编号", "把引理编号按出现顺序重排"]);
    assert.equal(shown.running, TURN.turnId);
    assert.equal(shown.phase, "pending");
    // 那一行落下来、开场那句开始写：真记录在同一个位置，只有一份，正在写的回复接在它后面
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "把引理编号按出现顺序重排", T0 + 3_000)], TURN, { partial: { turnId: TURN.turnId, text: "先把", thinking: "" } }));
    shown = view(data, echo, T0 + 3_000);
    assert.equal(shown.phase, "delivered");
    assert.deepEqual(shown.users, ["整理附录 B 的引理编号", "把引理编号按出现顺序重排"]);
    assert.equal(shown.ids[at], "u1");
    assert.equal(shown.ids.length, at + 2);
    assert.equal(shown.running, TURN.turnId);
  });

  test("同一句连发两次：两条；第二次在第一条之后等它自己的那一行", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read([...HISTORY, user("u1", "再跑一次"), reply("a1", "跑完了。")], null));
    const echo = send(data, "再跑一次", "bbbbbbbbbbbb");
    assert.deepEqual(view(data, echo, T0).users.filter((text) => text === "再跑一次").length, 2);
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "再跑一次"), reply("a1", "跑完了。")], { turnId: "bbbbbbbbbbbb" }));
    assert.equal(echoPhase(echo, data, T0), "pending");
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "再跑一次"), reply("a1", "跑完了。"), user("u2", "再跑一次")], { turnId: "bbbbbbbbbbbb" }));
    const shown = view(data, echo, T0);
    assert.equal(shown.phase, "delivered");
    assert.equal(shown.users.filter((text) => text === "再跑一次").length, 2);
  });

  test("记录里多出来的那一行字面不完全一样（云电脑那边改了空白等）：在跑的正是这一轮，也算到了，不画两份", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(data, "第一行\n\n第二行");
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "第一行\n第二行 ")], TURN));
    assert.equal(echoPhase(echo, data, T0), "delivered");
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "完全不同的转写")], TURN));
    assert.equal(view(data, echo, T0).users.length, 2);
  });

  test("新开的会话（还没有任何记录）第一句：一样画着、一样换成真记录（A6）", () => {
    let data: RemoteChatData = { ...EMPTY_REMOTE_CHAT, loading: false };
    const echo = send(data, "新会话的第一句");
    assert.deepEqual(view(data, echo, T0).users, ["新会话的第一句"]);
    data = mergeRemoteRead(data, read([], TURN));
    assert.deepEqual(view(data, echo, T0 + 1_500).users, ["新会话的第一句"]);
    data = mergeRemoteRead(data, read([user("n1", "新会话的第一句")], TURN));
    assert.deepEqual(view(data, echo, T0 + 3_000).users, ["新会话的第一句"]);
  });
});

describe("没送到 / 离开再回来（A5）", () => {
  test("看到过它在跑、这一轮结束了，记录里始终没有它：没送达（这句照旧画着，不丢）", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    let echo = send(data, "停得太早");
    data = mergeRemoteRead(data, read(HISTORY, TURN));
    echo = observeEcho(echo, data);
    data = mergeRemoteRead(data, read(HISTORY, null));
    const shown = view(data, echo, T0 + 2_000);
    assert.equal(shown.phase, "undelivered");
    assert.equal(shown.users.at(-1), "停得太早");
    assert.equal(shown.running, null);
  });

  test("这一轮以失败结束（比如选的模型不能用）：没送达；记录后来又有了它：算到了", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(data, "用不了的模型");
    data = mergeRemoteRead(data, read(HISTORY, null, { turnFailure: { turnId: TURN.turnId, code: "failed", detail: "model not found" } }));
    assert.equal(echoPhase(echo, data, T0 + 500), "undelivered");
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "用不了的模型")], null));
    assert.equal(echoPhase(echo, data, T0 + 600), "delivered");
  });

  test("一直没看到它在跑、云电脑说没有回合：宽限之内照旧等（可能是发话前就在路上的那次读），过了宽限算没送达", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(data, "秒退");
    data = mergeRemoteRead(data, read(HISTORY, null));
    assert.equal(echoPhase(echo, data, T0 + 1_000), "pending");
    assert.equal(view(data, echo, T0 + 1_000).running, TURN.turnId);
    assert.equal(echoPhase(echo, data, T0 + ECHO_GRACE_MS), "undelivered");
    assert.equal(view(data, echo, T0 + ECHO_GRACE_MS).running, null);
  });

  test("显示着本机缓存 / 连不上：只是还没确认，照旧等，不算没送达", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    let echo = send(data, "断网前发的");
    data = mergeRemoteRead(data, read(HISTORY, TURN));
    echo = observeEcho(echo, data);
    data = mergeRemoteRead(data, { ok: false, failure: "offline", detail: "ssh: connect to host gpubox port 22: Operation timed out" });
    assert.equal(echoPhase(echo, data, T0 + 60_000), "pending");
    const cached = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null, { cached: { confirmedAt: T0 } }));
    assert.equal(echoPhase(send(cached, "x"), cached, T0 + 60_000), "pending");
  });

  test("按会话记在模块里：离开（组件卸载）再回来还是那一句；别的会话不受影响；清掉就没了", () => {
    const ref = { host: "gpubox", dir: "/home/shared/generative-models", sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e" };
    const other = { ...ref, sessionId: "1f8fad5b-d9cb-469f-a165-70867728950e" };
    const echo = send(mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null)), "走开再回来");
    setEchoOf(ref, echo);
    assert.equal(echoOf({ ...ref }), echo);
    assert.equal(echoOf(other), null);
    assert.equal(echoOf({ ...ref, mirror: { linkId: "lk-0123456789abcdef" } }), null);
    setEchoOf(ref, null);
    assert.equal(echoOf(ref), null);
  });
});
