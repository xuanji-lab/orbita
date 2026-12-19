/**
 * `office:render` 出口闸门：HTML 上限按 **UTF-8 字节**（不是 JS 字符数）判，
 * 净化之后才允许进 renderer（脚本 / 外链在 IPC 前就没了）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { OFFICE_HTML_MAX_BYTES } from "../../shared/office.ts";
import { prepareOfficePreview } from "./preview.ts";

function htmlResult(html: string): Parameters<typeof prepareOfficePreview>[0] {
  return { kind: "html", html, version: "1.0.158", elapsedMs: 12 };
}

describe("prepareOfficePreview", () => {
  test("非 HTML 结果原样通过（不可用不是异常）", () => {
    assert.deepEqual(prepareOfficePreview({ kind: "unavailable", failure: { code: "unsupported-format" } }), {
      kind: "unavailable",
      failure: { code: "unsupported-format" },
    });
  });

  test("8 MB 是**字节**上限：3M 个汉字（字符数不到 8M、字节数 9 MB）必须降级", () => {
    // 2_796_203 个「中」= 8_388_609 字节 = 8 MB + 1 字节；字符串长度只有 2.8 M
    const html = "中".repeat(Math.ceil(OFFICE_HTML_MAX_BYTES / 3) + 1);
    assert.ok(html.length < OFFICE_HTML_MAX_BYTES, "字符数应当低于上限（否则这条用例证明不了字节语义）");
    assert.ok(Buffer.byteLength(html, "utf8") > OFFICE_HTML_MAX_BYTES);
    assert.deepEqual(prepareOfficePreview(htmlResult(html)), {
      kind: "unavailable",
      failure: { code: "html-too-large", megabytes: 9, limitMegabytes: 8 },
    });
  });

  test("正好 8 MB 的原文也拒：净化注入 CSP 后已超上限（验收 P0-3）", () => {
    const html = "a".repeat(OFFICE_HTML_MAX_BYTES);
    const result = prepareOfficePreview(htmlResult(html));
    assert.equal(result.kind, "unavailable");
    assert.ok(result.kind === "unavailable");
    assert.equal(result.failure.code, "html-too-large");
  });

  test("净化把文档写大（属性补引号）也要按**净化后**字节再拦一次", () => {
    // 验收最小复现：`<b a=b>` × 1,198,371 ≈ 8,388,597 B（净化前不到 8 MB）
    const repeated = Math.floor((OFFICE_HTML_MAX_BYTES - 11) / 7);
    const html = "<b a=b>".repeat(repeated);
    assert.ok(Buffer.byteLength(html, "utf8") < OFFICE_HTML_MAX_BYTES, "原始必须低于上限，否则证明不了净化后增长");
    const result = prepareOfficePreview(htmlResult(html));
    assert.equal(result.kind, "unavailable");
    assert.ok(result.kind === "unavailable");
    assert.equal(result.failure.code, "html-too-large");
    assert.ok(result.failure.code === "html-too-large" && result.failure.megabytes >= 11);
  });

  test("明显低于上限的正常文档仍然放行（净化后复检不会误杀）", () => {
    const html = '<html><body><p data-path="/Sheet1/A1">42</p></body></html>';
    const result = prepareOfficePreview(htmlResult(html));
    assert.equal(result.kind, "html");
  });

  test("进 renderer 前已净化：脚本 / on* / 外链 / meta refresh 都不在了，CSP 在", () => {
    const html = `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=https://evil/">
<script src="https://cdn.example/x.js"></script></head>
<body><img src="https://evil/x.png" onerror="alert(1)"><p data-path="/Sheet1/A1">42</p></body></html>`;
    const result = prepareOfficePreview(htmlResult(html));
    assert.equal(result.kind, "html");
    assert.ok(result.kind === "html");
    assert.equal(/<script/i.test(result.html), false);
    assert.equal(/onerror/i.test(result.html), false);
    assert.equal(result.html.includes("evil"), false);
    assert.equal(/http-equiv="refresh"/i.test(result.html), false);
    assert.match(result.html, /Content-Security-Policy/);
    assert.match(result.html, /42/);
  });
});
