/** 读结果的形状照 fixture：发话成功后先是回合在跑、记录里还没有那一行，过几秒那一行与开场在写的回复一起出现 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteReadResult } from "@shared/remote-sessions";
import { splitRecords } from "../chat/session-states.ts";
import { EMPTY_REMOTE_CHAT, mergeRemoteRead, remoteComposerState, transcriptWithPartial, type RemoteChatData } from "./remote-chat.ts";
import { ECHO_GRACE_MS, echoOf, echoPhase, echoStopAnswered, itemsWithEcho, observeEcho, setEchoOf, startEcho, turnWithEcho, type RemoteEcho } from "./remote-echo.ts";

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
    let shown = view(data, echo, T0 + 10);
    assert.deepEqual(shown.users, ["整理附录 B 的引理编号", "把引理编号按出现顺序重排"]);
    assert.equal(shown.running, TURN.turnId);
    const at = shown.ids.length - 1;
    data = mergeRemoteRead(data, read(HISTORY, TURN));
    echo = observeEcho(echo, data);
    assert.equal(echo.seenRunning, true);
    shown = view(data, echo, T0 + 1_500);
    assert.deepEqual(shown.users, ["整理附录 B 的引理编号", "把引理编号按出现顺序重排"]);
    assert.equal(shown.running, TURN.turnId);
    assert.equal(shown.phase, "pending");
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

  test("记录里多出来的那一行字面不完全一样（互联电脑那边改了空白等）：在跑的正是这一轮，也算到了，不画两份", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(data, "第一行\n\n第二行");
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "第一行\n第二行 ", T0 + 3_000)], TURN));
    assert.equal(echoPhase(echo, data, T0), "delivered");
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "完全不同的转写", T0 + 3_000)], TURN));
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

  test("一直没看到它在跑、互联电脑说没有回合：宽限之内照旧等（可能是发话前就在路上的那次读），过了宽限算没送达", () => {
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

describe("空档里停掉（D1）", () => {
  // 读结果照 fixture：发话后 700 ms 停，那一行还没落下来（FIXTURE_USER_DELAY_MS 之前），停了之后互联电脑没有回合、也没有那一行
  test("停的回音一到运行态马上收起；下一次确认过的读没有回合、没有这一行，就说没送达，不等宽限", () => {
    const before = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    let echo = send(before, "空档里停掉");
    assert.equal(view(before, echo, T0 + 700).running, TURN.turnId);
    // 回音到的时候手上还是发话前那份（互联电脑还没确认过这一轮在跑）
    echo = echoStopAnswered(echo, TURN.turnId, before);
    let shown = view(before, echo, T0 + 800);
    assert.equal(shown.running, null);
    assert.equal(shown.phase, "pending");
    assert.equal(shown.users.at(-1), "空档里停掉");
    const after = mergeRemoteRead(before, read(HISTORY, null));
    shown = view(after, echo, T0 + 1_500);
    assert.equal(shown.phase, "undelivered");
    assert.equal(shown.running, null);
    assert.equal(shown.users.at(-1), "空档里停掉");
    assert.equal(shown.users.filter((text) => text === "空档里停掉").length, 1);
  });

  test("停了之后那一行还是落下来了：换成那条真记录，只有一份、不再说没送达", () => {
    const before = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = echoStopAnswered(send(before, "停晚了一点"), TURN.turnId, before);
    let data = mergeRemoteRead(before, read(HISTORY, null));
    assert.equal(echoPhase(echo, data, T0 + 1_500), "undelivered");
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", "停晚了一点", T0 + 3_000)], null));
    const shown = view(data, echo, T0 + 3_500);
    assert.equal(shown.phase, "delivered");
    assert.deepEqual(shown.users, ["整理附录 B 的引理编号", "停晚了一点"]);
  });

  test("回音之前的那份读说它在跑：也马上收起；之后的读还说在跑就照它", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    let echo = send(data, "停");
    data = mergeRemoteRead(data, read(HISTORY, TURN));
    echo = observeEcho(echo, data);
    echo = echoStopAnswered(echo, TURN.turnId, data);
    assert.equal(view(data, echo, T0 + 900).running, null);
    data = mergeRemoteRead(data, read(HISTORY, TURN));
    assert.equal(view(data, echo, T0 + 1_500).running, TURN.turnId);
    assert.equal(echoPhase(echo, data, T0 + 1_500), "pending");
  });

  test("停的是别的回合：不动这一句", () => {
    const data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(data, "x");
    assert.equal(echoStopAnswered(echo, "ffffffffffff", data), echo);
  });

  test("没停、这一轮自己结束且互联电脑报了失败：照旧马上没送达（不受停的规则影响）", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(data, "自己失败");
    data = mergeRemoteRead(data, read(HISTORY, null, { turnFailure: { turnId: TURN.turnId, code: "failed", detail: "error: unknown model" } }));
    const shown = view(data, echo, T0 + 500);
    assert.equal(shown.phase, "undelivered");
    assert.equal(shown.running, null);
  });
});

describe("发话时手上的记录落后于互联电脑（D3）", () => {
  test("下一次读带来发话前就在的用户消息（别的设备说的），我的回合在跑、那一行没落下：照旧画着那句", () => {
    // 发话时显示着 [u0, a0]；互联电脑上其实已经有 [u0, a0, u1, a1]（u1 是这一轮开始之前别的设备发的）
    const stale = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(stale, "我这句");
    const behind = [...HISTORY, user("u1", "另一台设备上说的", T0 - 60_000), reply("a1", "收到。")];
    let data = mergeRemoteRead(stale, read(behind, TURN));
    let shown = view(data, echo, T0 + 1_000);
    assert.equal(shown.phase, "pending");
    assert.equal(shown.users.at(-1), "我这句");
    assert.equal(shown.running, TURN.turnId);
    // 时间与回合开始同一毫秒的旧消息也不算（这一轮的那一行一定晚于开始）
    data = mergeRemoteRead(stale, read([...HISTORY, user("u1", "另一台设备上说的"), reply("a1", "收到。")], TURN));
    assert.equal(echoPhase(echo, data, T0 + 1_000), "pending");
    // 我的那一行落下来、字面略有不同：在跑的正是这一轮、时间晚于开始，认它
    data = mergeRemoteRead(data, read([...behind, user("u2", "我这句 ", T0 + 3_000)], TURN));
    shown = view(data, echo, T0 + 3_000);
    assert.equal(shown.phase, "delivered");
    assert.equal(shown.users.filter((text) => text.startsWith("我这句")).length, 1);
  });

  test("互联电脑不知道这一轮几时开始（startedAt = 0）：只认内容对得上的", () => {
    const stale = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(stale, "我这句");
    const unknownStart = (records: TranscriptItem[]): RemoteReadResult => read(records, null, { turn: { ...TURN, by: ME, startedAt: 0 } });
    let data = mergeRemoteRead(stale, unknownStart([...HISTORY, user("u1", "转写不一样", T0 + 3_000)]));
    assert.equal(echoPhase(echo, data, T0 + 3_000), "pending");
    data = mergeRemoteRead(data, unknownStart([...HISTORY, user("u1", "转写不一样", T0 + 3_000), user("u2", "我这句", T0 + 3_000)]));
    assert.equal(echoPhase(echo, data, T0 + 3_000), "delivered");
  });
});

describe("带会话引用的那一句", () => {
  test("记录里的引用标签多了主进程写的 file：仍认得是刚发的那句", () => {
    const sent = '对照 <referenced_task id="6b1c2d3e-1111-4111-8111-000000000001" title="对照表" share="name" />';
    const landed = '对照 <referenced_task id="6b1c2d3e-1111-4111-8111-000000000001" title="对照表" share="name" file="/home/dev/.orbita-shared/refs/x/0123456789abcdef.txt" />';
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, read(HISTORY, null));
    const echo = send(data, sent);
    data = mergeRemoteRead(data, read([...HISTORY, user("u1", landed, T0 + 3_000)], null));
    assert.equal(echoPhase(echo, data, T0 + 3_000), "delivered");
  });
});
