/**
 * 卡住检测（P0-3）：同一目标签名连续 3 次无效才触发；成功一次即清零；会话/签名互不影响。
 *
 * 签名本身也要钉住：坐标 / 选择器 / ref / name / key / url 进签名，**正文绝不进**
 * （否则密码会落进内存账本与审计）。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { COMPUTER_USE_STUCK_LIMIT, createComputerUseStuckDetector, writeActionSignature } from "./stuck.ts";

describe("写动作签名", () => {
  test("目标字段进签名；正文不进", () => {
    assert.equal(writeActionSignature({ action: "click", x: 10, y: 20 }), "click:left:single:10,20");
    assert.equal(writeActionSignature({ action: "click", x: 10, y: 20, double: true, button: "right" }), "click:right:double:10,20");
    assert.equal(writeActionSignature({ action: "key", key: "enter" }), "key:enter");
    assert.equal(writeActionSignature({ action: "type", text: "my-password" }), "type");
    assert.equal(writeActionSignature({ action: "uia-act", window: 7, ref: "g2:r3", perform: "invoke" }), "uia-act:7:g2:r3:invoke");
    assert.equal(writeActionSignature({ action: "sandbox-click", selector: "#go" }), "sandbox-click:#go");
    assert.equal(writeActionSignature({ action: "sandbox-navigate", url: "https://example.com/a" }), "sandbox-navigate:https://example.com/a");
    assert.equal(writeActionSignature({ action: "sandbox-type", selector: "#pw", text: "hunter2" }), "sandbox-type:#pw");
    // 读动作没有签名
    assert.equal(writeActionSignature({ action: "screenshot" }), "");
    assert.equal(writeActionSignature({ action: "verify", expect: { kind: "element-exists", selector: "#x" } }), "");
  });

  test("type 的正文与 sandbox-type 的 text 都不会出现在签名里", () => {
    assert.equal(writeActionSignature({ action: "sandbox-type", selector: "#pw", text: "hunter2" }).includes("hunter2"), false);
  });
});

describe("连续无效计数", () => {
  test("连续 3 次同一签名才到线；成功一次清零", () => {
    const detector = createComputerUseStuckDetector();
    const signature = writeActionSignature({ action: "click", x: 1, y: 2 });
    assert.equal(detector.record("A", signature, true), 1);
    assert.equal(detector.record("A", signature, true), 2);
    assert.equal(detector.record("A", signature, false), 0, "成功一次就清零（连续的定义）");
    assert.equal(detector.record("A", signature, true), 1);
    assert.equal(detector.record("A", signature, true), 2);
    assert.equal(detector.record("A", signature, true), COMPUTER_USE_STUCK_LIMIT);
  });

  test("不同签名 / 不同会话各记各的", () => {
    const detector = createComputerUseStuckDetector();
    assert.equal(detector.record("A", "click:1,2", true), 1);
    assert.equal(detector.record("A", "click:3,4", true), 1, "换目标从 1 开始");
    assert.equal(detector.record("B", "click:1,2", true), 1, "别的会话不受影响");
    assert.equal(detector.countOf("A", "click:1,2"), 1);
  });

  test("reset 只清本会话", () => {
    const detector = createComputerUseStuckDetector();
    detector.record("A", "click:1,2", true);
    detector.record("A", "click:1,2", true);
    detector.record("B", "click:1,2", true);
    detector.reset("A");
    assert.equal(detector.countOf("A", "click:1,2"), 0);
    assert.equal(detector.countOf("B", "click:1,2"), 1);
  });
});
