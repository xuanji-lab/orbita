import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handoffCardOf, isHandoffStopArgs } from "./handoff.ts";

const card = {
  handoffId: "00000000-0000-4000-8000-000000000001",
  title: "跑消融实验",
  host: "gpubox",
  dir: "/srv/shared/paper",
  workspaceName: "论文",
  sessionId: "11111111-2222-4333-8444-555555555555",
  state: "running",
};

describe("handoffCardOf", () => {
  it("逐字段读；坏值 / 缺字段 / 不认识的状态回 null；fixture 只认 true", () => {
    assert.deepEqual(handoffCardOf({ handoff: card }), card);
    assert.deepEqual(handoffCardOf({ handoff: { ...card, fixture: true } }), { ...card, fixture: true });
    assert.deepEqual(handoffCardOf({ handoff: { ...card, fixture: "yes" } }), card);
    assert.equal(handoffCardOf({ handoff: { ...card, state: "flying" } }), null);
    assert.equal(handoffCardOf({ handoff: { ...card, host: 1 } }), null);
    assert.equal(handoffCardOf({}), null);
    assert.equal(handoffCardOf(null), null);
  });
});

describe("isHandoffStopArgs", () => {
  it("交接 id 要是 UUID，发起会话 id 非空", () => {
    assert.equal(isHandoffStopArgs({ parentId: "p", handoffId: card.handoffId }), true);
    assert.equal(isHandoffStopArgs({ parentId: "p", handoffId: "../x" }), false);
    assert.equal(isHandoffStopArgs({ parentId: "", handoffId: card.handoffId }), false);
    assert.equal(isHandoffStopArgs(null), false);
  });
});
