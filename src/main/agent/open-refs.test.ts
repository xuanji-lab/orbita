import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { OPENED_REFS_MAX } from "../../shared/session.ts";
import { openRefsAfterSend, openRefsOf } from "./open-refs.ts";

const W = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";

describe("发送请求里的 openRefs", () => {
  test("只认用户从输入框发的这一轮：自动化、子会话通道开的轮带了也不算", () => {
    assert.deepEqual(openRefsOf({ sessionId: W, openRefs: [B] }, "user"), [B]);
    assert.deepEqual(openRefsOf({ sessionId: W, openRefs: [B] }, "automation"), []);
    assert.deepEqual(openRefsOf({ sessionId: W, openRefs: [B] }, "channel"), []);
  });

  test("不是数组、不是会话 id、写的会话自己、重复的都丢掉", () => {
    assert.deepEqual(openRefsOf({ sessionId: W, openRefs: `${B}` }, "user"), []);
    assert.deepEqual(openRefsOf({ sessionId: W, openRefs: [B, 7, "../x", "bbbbbbbb2222", W, B, C] }, "user"), [B, C]);
    assert.deepEqual(openRefsOf({ sessionId: W }, "user"), []);
  });

  test("一次最多开 OPENED_REFS_MAX 条，多出来的不收", () => {
    const many = Array.from({ length: OPENED_REFS_MAX + 5 }, (_, i) => `dddddddd-4444-4444-8444-${String(i).padStart(12, "0")}`);
    const ids = openRefsOf({ sessionId: W, openRefs: many }, "user");
    assert.equal(ids.length, OPENED_REFS_MAX);
    assert.deepEqual(ids, many.slice(0, OPENED_REFS_MAX));
  });

  test("没有要开的就不问上传侧；上传侧出错不拦发送", async () => {
    const asked: string[][] = [];
    await openRefsAfterSend({ sessionId: W }, "user", async (_id, ids) => asked.push([...ids]));
    await openRefsAfterSend({ sessionId: W, openRefs: [B] }, "automation", async (_id, ids) => asked.push([...ids]));
    assert.equal(asked.length, 0);
    await openRefsAfterSend({ sessionId: W, openRefs: [B] }, "user", async (_id, ids) => asked.push([...ids]));
    assert.deepEqual(asked, [[B]]);
    const original = console.error;
    console.error = () => undefined;
    try {
      await openRefsAfterSend({ sessionId: W, openRefs: [B] }, "user", () => Promise.reject(new Error("offline")));
    } finally {
      console.error = original;
    }
  });
});
