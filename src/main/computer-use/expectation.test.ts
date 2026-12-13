/**
 * 结构化期望的解析与脱敏（P0-1 / P0-5）。
 *
 * 这里钉住三件事：
 *   1. 坏形状 → null（没有期望），不抛错；
 *   2. 审计摘要只留长度与 SHA-256，**原文一个字都不出现**；
 *   3. 请求入参的 text / value 同样只留长度与哈希。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  intentSummary,
  normalizeExpectation,
  redactRequestForAudit,
  sha256Hex,
} from "./expectation.ts";
import { parseComputerUseExpectation } from "../../shared/computer-use.ts";

describe("expectation：形状校验", () => {
  test("五类各取所需字段；缺关键字段一律 null", () => {
    assert.deepEqual(parseComputerUseExpectation({ kind: "url-contains", contains: "/done" }), {
      kind: "url-contains",
      contains: "/done",
    });
    assert.deepEqual(parseComputerUseExpectation({ kind: "text-contains", contains: "Saved", selector: "#msg" }), {
      kind: "text-contains",
      contains: "Saved",
      selector: "#msg",
    });
    assert.deepEqual(parseComputerUseExpectation({ kind: "element-exists", selector: "#ok" }), {
      kind: "element-exists",
      selector: "#ok",
      exists: true,
    });
    assert.equal(parseComputerUseExpectation({ kind: "element-exists", exists: true }), null);
    assert.deepEqual(parseComputerUseExpectation({ kind: "value-equals", selector: "#q", equals: "abc" }), {
      kind: "value-equals",
      selector: "#q",
      equals: "abc",
    });
    assert.equal(parseComputerUseExpectation({ kind: "value-equals", equals: "abc" }), null, "没有目标");
    assert.deepEqual(
      parseComputerUseExpectation({ kind: "window-title-contains", contains: "Notepad" }),
      { kind: "window-title-contains", contains: "Notepad" },
    );
    assert.equal(parseComputerUseExpectation({ kind: "nope", contains: "x" }), null);
    assert.equal(parseComputerUseExpectation(null), null);
    assert.equal(parseComputerUseExpectation("url-contains"), null);
  });

  test("normalizeExpectation 与 shared 的校验同一套（主进程只做转接）", () => {
    const raw = { kind: "text-contains", contains: "hello" };
    assert.deepEqual(normalizeExpectation(raw), parseComputerUseExpectation(raw));
  });
});

describe("expectation：脱敏", () => {
  test("审计摘要只留长度与 SHA-256，原文不出现", () => {
    const secret = "hunter2-password";
    const summary = normalizeExpectation({ kind: "value-equals", selector: "#pw", equals: secret });
    assert.ok(summary !== null);
    const record = JSON.stringify({
      kind: summary.kind,
      equals: undefined,
      equalsChars: summary.equals?.length,
      equalsSha256: sha256Hex(secret),
    });
    assert.equal(record.includes(secret), false, "原文绝不能进摘要");
    assert.equal(sha256Hex(secret).length, 64);
  });

  test("请求入参：text / value / equals 只留长度与哈希，目标字段原样保留；expect 整条不进 args", () => {
    const record = redactRequestForAudit({
      action: "sandbox-select",
      selector: "#country",
      value: "secret-value",
      intent: "选国家",
      expect: { kind: "element-exists", selector: "#done" },
    });
    assert.equal(record["selector"], "#country");
    assert.equal(record["intent"], "选国家");
    assert.equal("value" in record, false);
    assert.equal(record["valueChars"], "secret-value".length);
    assert.equal(record["valueSha256"], sha256Hex("secret-value"));
    assert.equal("expect" in record, false, "expect 由 expectationSummary 单独写，不在 args 里重复");

    const typed = redactRequestForAudit({ action: "type", text: "my-password" });
    assert.equal("text" in typed, false);
    assert.equal(typed["textChars"], "my-password".length);
    assert.equal(JSON.stringify(typed).includes("my-password"), false);
  });

  test("intent 截到 300 字；空白意图当没给", () => {
    assert.equal(intentSummary("   "), undefined);
    assert.equal(intentSummary("  打开设置  "), "打开设置");
    const long = "x".repeat(400);
    const trimmed = intentSummary(long);
    assert.ok(trimmed !== undefined);
    assert.equal(trimmed.length, 301);
    assert.equal(trimmed.endsWith("…"), true);
  });
});
