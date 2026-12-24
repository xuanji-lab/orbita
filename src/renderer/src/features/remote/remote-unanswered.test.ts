/**
 * 复现路径的界面那一半（2026-12-20）：fixture-unseen.test.ts 验过满载 fixture + 本机缓存推出来的那串读结果——
 * 缓存那一推（没有运行态、最后一步没有结果）→ 连不上 → 连回来整份、在跑。这里用同样形状的读结果，按 RemoteChat
 * 同一个顺序（mergeRemoteRead → remoteComposerState → splitRecords → interruptedToolCallIds + remoteUnansweredCalls）
 * 串起来，验对话区说什么：没被确认时不说「被你打断」，确认后换回真状态；别人的断在半路说「已中断」。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteReadResult, RemoteTurn } from "@shared/remote-sessions";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { splitRecords } from "../chat/session-states.ts";
import { indexToolResults, interruptedToolCallIds } from "../chat/tool-results.ts";
import { unansweredWording, type UnansweredCalls } from "../chat/unanswered-calls.ts";
import { EMPTY_REMOTE_CHAT, mergeRemoteRead, remoteComposerState, remoteUnansweredCalls, type RemoteChatData } from "./remote-chat.ts";

const MODEL = { provider: "anthropic", id: "claude-opus-4-5" } as const;
const ME = { id: "a".repeat(32), name: "我" };
const TURN: RemoteTurn = { turnId: "0123456789ab", by: ME, startedAt: 1 };

const user = (id: string, text: string): TranscriptItem => ({ id, role: "user", content: [{ type: "text", text }], timestamp: 1 });
const call = (id: string, callId: string, command: string): TranscriptItem => ({
  id,
  role: "assistant",
  content: [{ type: "toolCall", toolCallId: callId, toolName: "bash", input: { command } }],
  model: MODEL,
  timestamp: 2,
  status: "complete",
  stopReason: "toolUse",
});
const result = (id: string, callId: string, command: string): TranscriptItem => ({
  id,
  role: "tool",
  toolCallId: callId,
  toolName: "bash",
  input: { command },
  content: [{ type: "text", text: "ok" }],
  timestamp: 3,
  status: "complete",
  isError: false,
});

/** 离开时那一份：头一步有结果，最后一步发出去、结果还没回 */
const LEFT = [user("u0", "跑 CIFAR-10 记忆化实验"), call("a0", "c0", "nvidia-smi"), result("t0", "c0", "nvidia-smi"), call("a1", "c1", "python train.py --n 500")];
const CACHED: RemoteReadResult = { ok: true, records: LEFT, authors: [], reset: true, cursor: "", turn: null, turnFailure: null, cached: { confirmedAt: 1000 } };
const OFFLINE: RemoteReadResult = { ok: false, failure: "offline", detail: "ssh: connect to host gpubox port 22: Operation timed out" };
const BACK: RemoteReadResult = { ok: true, records: LEFT, authors: [], reset: true, cursor: "g1:4", turn: TURN, turnFailure: null };

/** RemoteChat 交给对话区的：这一轮在不在跑、哪几步判成「结果不会来了」、怎么说 */
function view(data: RemoteChatData, owner: "mine" | "others" | "mirror"): { turnActive: boolean; unanswered: string[]; mode: UnansweredCalls } {
  const composer = remoteComposerState(data, owner !== "mine");
  const turn = composer.kind === "mine" || composer.kind === "read-only" ? composer.turn : null;
  const items = splitRecords(data.records).items;
  return {
    turnActive: turn !== null,
    unanswered: [...interruptedToolCallIds(items, indexToolResults(items), turn !== null)],
    mode: remoteUnansweredCalls(data, owner),
  };
}

describe("断开后再打开我在跑的那条（缓存 → 连不上 → 连回来）", () => {
  test("缓存那一推：最后一步判成没结果，但只说「上次看到时还没有结果」——组头不说「被你打断」", () => {
    const shown = view(mergeRemoteRead(EMPTY_REMOTE_CHAT, CACHED), "mine");
    assert.deepEqual(shown, { turnActive: false, unanswered: ["c1"], mode: "unseen" });
    assert.equal(unansweredWording(shown.mode, zh).head, null);
    assert.equal(unansweredWording(shown.mode, zh).step, "上次看到时还没有结果");
    assert.equal(unansweredWording(shown.mode, en).step, "No result yet when last seen");
  });

  test("连不上：照旧画缓存那一份，照旧不说打断", () => {
    const data = mergeRemoteRead(mergeRemoteRead(EMPTY_REMOTE_CHAT, CACHED), OFFLINE);
    assert.equal(data.records.length, LEFT.length);
    assert.deepEqual(view(data, "mine"), { turnActive: false, unanswered: ["c1"], mode: "unseen" });
  });

  test("连回来：回合在跑，那一步不再判成没结果（照旧在跑），措辞换回 by-you", () => {
    const data = mergeRemoteRead(mergeRemoteRead(mergeRemoteRead(EMPTY_REMOTE_CHAT, CACHED), OFFLINE), BACK);
    assert.deepEqual(view(data, "mine"), { turnActive: true, unanswered: [], mode: "by-you" });
  });

  test("连回来时这一轮已经被我停了（互联电脑说没在跑）：才是「被你打断」", () => {
    const data = mergeRemoteRead(mergeRemoteRead(EMPTY_REMOTE_CHAT, CACHED), { ...BACK, turn: null });
    const shown = view(data, "mine");
    assert.deepEqual(shown, { turnActive: false, unanswered: ["c1"], mode: "by-you" });
    assert.equal(unansweredWording(shown.mode, zh).head, "被你打断");
  });

  test("在线时直接打开（没有缓存）：在跑，什么都不判", () => {
    assert.deepEqual(view(mergeRemoteRead(EMPTY_REMOTE_CHAT, BACK), "mine"), { turnActive: true, unanswered: [], mode: "by-you" });
  });
});

describe("别人的 / 副本", () => {
  const ended: RemoteReadResult = { ...BACK, turn: null };
  test("别人的、互联电脑确认过没在跑：「已中断」，不说「你」", () => {
    const shown = view(mergeRemoteRead(EMPTY_REMOTE_CHAT, ended), "others");
    assert.deepEqual(shown, { turnActive: false, unanswered: ["c1"], mode: "ended" });
    assert.equal(unansweredWording(shown.mode, zh).head, "已中断");
    assert.equal(unansweredWording(shown.mode, en).head, "Interrupted");
  });

  test("别人的、互联电脑说在跑：照旧在跑", () => {
    assert.deepEqual(view(mergeRemoteRead(EMPTY_REMOTE_CHAT, BACK), "others"), { turnActive: true, unanswered: [], mode: "ended" });
  });

  test("别人的缓存 / 连不上：同我的一样只说没看到结果", () => {
    assert.equal(view(mergeRemoteRead(EMPTY_REMOTE_CHAT, CACHED), "others").mode, "unseen");
    assert.equal(view(mergeRemoteRead(mergeRemoteRead(EMPTY_REMOTE_CHAT, ended), OFFLINE), "others").mode, "unseen");
  });

  test("副本：读结果不带运行态，分不清在不在跑——只说没看到结果", () => {
    assert.equal(view(mergeRemoteRead(EMPTY_REMOTE_CHAT, ended), "mirror").mode, "unseen");
  });
});
