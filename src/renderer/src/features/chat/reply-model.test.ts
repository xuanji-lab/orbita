import { describe, test } from "node:test";
import { deepStrictEqual } from "node:assert/strict";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { replyModelMarks } from "./reply-model.ts";
import { flattenRenderUnits, groupToolUnits, groupTurnsByTurn, indexToolResults } from "./tool-results.ts";
import { isPartialRecordId } from "../remote/remote-chat.ts";

const OPUS = { provider: "orbita:unassigned", id: "claude-opus-4-5" };
const SONNET = { provider: "orbita:unassigned", id: "claude-sonnet-4-5" };
const UNKNOWN = { provider: "orbita:unassigned", id: "unknown" };

function user(id: string, at: number): TranscriptItem {
  return { id, role: "user", content: [{ type: "text", text: `问 ${id}` }], timestamp: at };
}
function answer(id: string, model: { provider: string; id: string }, at: number): TranscriptItem {
  return { id, role: "assistant", content: [{ type: "text", text: `答 ${id}` }], model, timestamp: at, status: "complete", stopReason: "stop" };
}
function call(id: string, callId: string, model: { provider: string; id: string }, at: number): TranscriptItem {
  return {
    id,
    role: "assistant",
    content: [{ type: "toolCall", toolCallId: callId, toolName: "bash", input: { command: "ls" } }],
    model,
    timestamp: at,
    status: "complete",
    stopReason: "toolUse",
  };
}
function result(id: string, callId: string, at: number): TranscriptItem {
  return { id, role: "tool", toolCallId: callId, toolName: "bash", input: { command: "ls" }, content: [{ type: "text", text: "a" }], timestamp: at, status: "complete", isError: false };
}

function marks(records: TranscriptItem[]): [string, string][] {
  const view = groupTurnsByTurn(groupToolUnits(flattenRenderUnits(records)), false, indexToolResults(records));
  return [...replyModelMarks(view, records, isPartialRecordId)].map(([key, model]) => [key, model.id]);
}

describe("replyModelMarks：每条回答一行模型", () => {
  test("每条回答只在第一行挂一次（工具步骤不另挂）；换了模型的那条跟着换；没写模型的不挂", () => {
    const records = [
      user("u1", 1),
      answer("a1", OPUS, 2),
      user("u2", 3),
      call("a2c", "c2", OPUS, 4),
      result("t2", "c2", 5),
      answer("a2", OPUS, 6),
      user("u3", 7),
      answer("a3", SONNET, 8),
      user("u4", 9),
      answer("a4", UNKNOWN, 10),
    ];
    const got = marks(records);
    deepStrictEqual(got.map(([, id]) => id), ["claude-opus-4-5", "claude-opus-4-5", "claude-sonnet-4-5"]);
    deepStrictEqual(new Set(got.map(([key]) => key)).size, 3);
  });

  test("一条回答里先没写、后写了：用写了的那条；逐字长的那一条（借来的模型）不算", () => {
    deepStrictEqual(marks([user("u1", 1), call("a0", "c0", UNKNOWN, 2), result("t0", "c0", 3), answer("a1", SONNET, 4)]).map(([, id]) => id), [
      "claude-sonnet-4-5",
    ]);
    deepStrictEqual(marks([user("u1", 1), answer("partial:abc:1", OPUS, 2)]), []);
  });

  test("一条回答里中途换了模型：标第一条写明模型的那条（行挂在回答第一行上方）", () => {
    const records = [user("u1", 1), call("a1c", "c1", OPUS, 2), result("t1", "c1", 3), answer("a1", SONNET, 4)];
    deepStrictEqual(marks(records).map(([, id]) => id), ["claude-opus-4-5"]);
  });

  test("段首就是回答（尾段接在最后一条用户消息之后）：按段首那几条记录的模型挂", () => {
    deepStrictEqual(marks([answer("a1", SONNET, 2)]).map(([, id]) => id), ["claude-sonnet-4-5"]);
  });
});
