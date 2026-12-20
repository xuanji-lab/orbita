/**
 * requestId 问答通道的账（4-3 立，B-1 泛化）：配对、迟到回执丢弃、
 * 泛型载荷原样到达。具体工具如何翻参数在各自测试（store-tools / task-tools）。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { RequestBroker } from "./request-broker.ts";
import type { ReadTaskOutcome } from "../shared/agent-ipc.ts";

describe("RequestBroker", () => {
  test("回执按 requestId 配对，泛型载荷原样到达（readTaskOutcome 同款形状）", async () => {
    const sent: object[] = [];
    const broker = new RequestBroker((event) => sent.push(event));
    const pending = broker.request<ReadTaskOutcome>({ type: "readTaskRequest", sessionId: "s1", task: "demo" });
    const event = sent[0] as Record<string, unknown>;
    assert.equal(event.type, "readTaskRequest");
    assert.equal(event.sessionId, "s1");
    assert.equal(typeof event.requestId, "string");
    broker.resolve(
      String(event.requestId),
      { ok: true, card: { sessionId: "t1", title: "Demo", mode: "briefing", roundCount: 3 }, text: "…body…" },
    );
    const result = await pending;
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.card?.title, "Demo");
      assert.equal(result.text, "…body…");
    }
  });

  test("迟到的回执（未知 requestId）静默丢弃，不炸", () => {
    const broker = new RequestBroker(() => undefined);
    broker.resolve("never-sent", { ok: true });
    // 没抛就是过
  });

  test("并发请求互不串线：各回各的", async () => {
    const sent: object[] = [];
    const broker = new RequestBroker((event) => sent.push(event));
    const first = broker.request<ReadTaskOutcome>({ type: "readTaskRequest", task: "a" });
    const second = broker.request<ReadTaskOutcome>({ type: "readTaskRequest", task: "b" });
    const idOf = (index: number): string => String((sent[index] as Record<string, unknown>).requestId);
    broker.resolve(idOf(1), { ok: false, error: "second failed" });
    broker.resolve(idOf(0), { ok: false, error: "first failed" });
    const firstResult = await first;
    const secondResult = await second;
    assert.equal(firstResult.ok, false);
    assert.equal(secondResult.ok, false);
    if (!firstResult.ok) assert.match(firstResult.error, /first/);
    if (!secondResult.ok) assert.match(secondResult.error, /second/);
  });

  test("超时按请求给：到点回一句人话，之后迟到的回执丢弃", async () => {
    const sent: object[] = [];
    const broker = new RequestBroker((event) => sent.push(event));
    const pending = broker.request<ReadTaskOutcome>({ type: "readTaskRequest" }, 20);
    const result = await pending;
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /回执/);
    broker.resolve(String((sent[0] as Record<string, unknown>).requestId), { ok: true, card: null, text: "late" });
  });

  test("取消：立刻拒掉等待，并先发 cancelAgentRequest（同一个 requestId）给主进程", async () => {
    const sent: Record<string, unknown>[] = [];
    const broker = new RequestBroker((event) => sent.push(event as Record<string, unknown>));
    const controller = new AbortController();
    const pending = broker.request<ReadTaskOutcome>(
      { type: "officeRequest", sessionId: "s1" },
      undefined,
      controller.signal,
    );
    const requestId = String(sent[0]?.requestId);
    assert.equal(sent[0]?.type, "officeRequest");

    controller.abort();
    await assert.rejects(pending, /Stopped/);
    assert.equal(broker.inFlight, 0, "取消后不能留登记（否则迟到回执还会结掉一次）");

    const cancel = sent.find((event) => event.type === "cancelAgentRequest");
    assert.ok(cancel !== undefined, "必须告诉主进程去杀进程树");
    assert.equal(cancel.requestId, requestId, "取消要用请求的同一个 requestId");

    // 迟到回执：requestId 已经不认识，静默丢弃（不抛、不复活那个 promise）
    broker.resolve(requestId, { ok: true, card: null, text: "late" });
  });

  test("取消前就已经 aborted：连请求都不发", async () => {
    const sent: object[] = [];
    const broker = new RequestBroker((event) => sent.push(event));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => broker.request<ReadTaskOutcome>({ type: "officeRequest" }, undefined, controller.signal),
      /Stopped/,
    );
    assert.deepEqual(sent, []);
    assert.equal(broker.inFlight, 0);
  });

  test("正常回执与取消互不串线：取消一条，另一条照常拿到结果", async () => {
    const sent: Record<string, unknown>[] = [];
    const broker = new RequestBroker((event) => sent.push(event as Record<string, unknown>));
    const controller = new AbortController();
    const doomed = broker.request<ReadTaskOutcome>({ type: "officeRequest" }, undefined, controller.signal);
    const survivor = broker.request<ReadTaskOutcome>({ type: "docxExportRequest" }, undefined);
    const doomedId = String(sent[0]?.requestId);
    const survivorId = String(sent[1]?.requestId);
    controller.abort();
    await assert.rejects(doomed, /Stopped/);
    broker.resolve(survivorId, { ok: true, card: null, text: "done" });
    const result = await survivor;
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.text, "done");
    broker.resolve(doomedId, { ok: false, error: "late" });
  });
});
