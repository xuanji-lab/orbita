/**
 * 主进程的取消登记表：agent 的 requestId → AbortController。
 * 这里钉三件事：取消是幂等的、按会话 / 全量兜底能覆盖取消消息送不到的情况、
 * 落定后登记一定清掉（否则下一次同 id 的请求会拿到一个已经 abort 的信号）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { RequestCancellationRegistry } from "./request-cancellation.ts";

describe("RequestCancellationRegistry", () => {
  test("begin → cancel：signal 被触发；重复取消 / 未知 id 都是无操作", () => {
    const registry = new RequestCancellationRegistry();
    const signal = registry.begin("r1", "s1");
    assert.equal(signal.aborted, false);
    assert.equal(registry.cancel("r1"), true);
    assert.equal(signal.aborted, true);
    assert.equal(registry.cancel("r1"), true, "已经登记的请求再取消一次仍是「找到了」");
    assert.equal(registry.cancel("never"), false);
    assert.equal(registry.size, 1);
  });

  test("end 后取消不到；同一个 requestId 重新登记拿到的是新信号", () => {
    const registry = new RequestCancellationRegistry();
    const first = registry.begin("r1", "s1");
    registry.cancel("r1");
    registry.end("r1");
    assert.equal(registry.size, 0);
    assert.equal(registry.cancel("r1"), false);

    const second = registry.begin("r1", "s1");
    assert.notEqual(second, first);
    assert.equal(second.aborted, false, "旧登记的 abort 不能漏到新请求上");
  });

  test("cancelSession 只动那条会话；cancelAll 兜住 agent 进程整个没了", () => {
    const registry = new RequestCancellationRegistry();
    const a = registry.begin("a", "s1");
    const b = registry.begin("b", "s2");
    const c = registry.begin("c", "s1");
    assert.equal(registry.cancelSession("s1"), 2);
    assert.equal(a.aborted, true);
    assert.equal(c.aborted, true);
    assert.equal(b.aborted, false, "别的会话的请求不该被牵连");
    assert.equal(registry.cancelSession("s1"), 2, "仍在登记里（end 由请求落定自己调）");
    assert.equal(registry.cancelAll(), 3);
    assert.equal(b.aborted, true);
  });
});
