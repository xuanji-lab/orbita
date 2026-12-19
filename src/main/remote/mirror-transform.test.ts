import { test } from "node:test";
import assert from "node:assert/strict";
import { mirrorLine } from "./mirror-transform.ts";

const PIXELS = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";

test("普通文字记录原样（store 写出来的行，改写前后同一串字节）", () => {
  const line = JSON.stringify({ id: "u1", role: "user", content: [{ type: "text", text: "修一下登录页" }], timestamp: 2000 });
  assert.equal(mirrorLine(line), `${line}\n`);
});

test("用户消息里的图：data 置空、original 去掉、标 not-synced；文字块不动", () => {
  const line = JSON.stringify({
    id: "u1",
    role: "user",
    content: [
      { type: "text", text: "看这张" },
      { type: "image", data: PIXELS, mimeType: "image/png", original: { ref: "a1b2.png" } },
    ],
    timestamp: 2000,
  });
  const out = JSON.parse(mirrorLine(line) ?? "null") as { content: Record<string, unknown>[] };
  assert.deepEqual(out.content[0], { type: "text", text: "看这张" });
  assert.deepEqual(out.content[1], { type: "image", data: "", mimeType: "image/png", omitted: "not-synced" });
  assert.ok(!(mirrorLine(line) ?? "").includes(PIXELS));
});

test("工具结果：content 里的图块与 details.showImage.images[]（没有 type 字段，只有 mimeType）都拿掉数据", () => {
  const line = JSON.stringify({
    id: "t1",
    role: "tool",
    toolCallId: "c1",
    toolName: "show_image",
    content: [{ type: "image", data: PIXELS, mimeType: "image/jpeg" }, { type: "text", text: "截图" }],
    details: { showImage: { images: [{ data: PIXELS, mimeType: "image/webp", name: "shot.webp" }] } },
    timestamp: 3000,
  });
  const text = mirrorLine(line) ?? "";
  assert.ok(!text.includes(PIXELS));
  const out = JSON.parse(text) as { details: { showImage: { images: Record<string, unknown>[] } } };
  assert.deepEqual(out.details.showImage.images[0], { data: "", mimeType: "image/webp", name: "shot.webp", omitted: "not-synced" });
});

test("不是图的 data 字段不动（mimeType 不是 image/、也没有 type: image）", () => {
  const line = JSON.stringify({ id: "t2", role: "tool", details: { file: { data: "keep", mimeType: "application/pdf" } }, timestamp: 1 });
  assert.equal(mirrorLine(line), `${line}\n`);
});

test("intent-recall 整行不传；解析不了 / 不是对象 / 空行 → 不传", () => {
  assert.equal(mirrorLine(JSON.stringify({ id: "r1", role: "intent-recall", timestamp: 1, hits: [{ title: "别的会话" }] })), null);
  assert.equal(mirrorLine('{"id":"x","role":"user"'), null);
  assert.equal(mirrorLine("[1,2]"), null);
  assert.equal(mirrorLine("   "), null);
});

test("嵌套过深（走不完就保证不了里面没有图）→ 整行不传", () => {
  let nested: unknown = { type: "image", data: PIXELS };
  for (let i = 0; i < 80; i += 1) nested = { inner: nested };
  assert.equal(mirrorLine(JSON.stringify({ id: "d", role: "tool", details: nested })), null);
});

test("改写后超过 8 MiB 的一行 → 占位行（留 id / role / timestamp / 工具调用，标 too-large 与原本的字节数）；刚好 8 MiB 照传", () => {
  const LIMIT = 8 * 1024 * 1024;
  const record = { id: "t9", role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "" }], timestamp: 3000 };
  const shell = `${JSON.stringify(record)}\n`.length;
  // 恰好 LIMIT 字节（含换行）：原样
  const exact = JSON.stringify({ ...record, content: [{ type: "text", text: "x".repeat(LIMIT - shell) }] });
  assert.equal(Buffer.byteLength(`${exact}\n`), LIMIT);
  assert.equal(mirrorLine(exact), `${exact}\n`);
  // 多一个字节：占位。多字节字符按 UTF-8 字节量，不按字符数
  const over = JSON.stringify({ ...record, content: [{ type: "text", text: "x".repeat(LIMIT - shell + 1) }] });
  assert.equal(mirrorLine(over), `${JSON.stringify({ id: "t9", role: "toolResult", timestamp: 3000, toolCallId: "call-1", toolName: "bash", omitted: "too-large", omittedBytes: LIMIT + 1 })}\n`);
  const wide = JSON.stringify({ id: "a1", role: "assistant", content: [{ type: "text", text: "汉".repeat(Math.ceil(LIMIT / 3)) }], timestamp: 4000 });
  const placeholder = JSON.parse(mirrorLine(wide) ?? "null") as Record<string, unknown>;
  assert.deepEqual(placeholder, { id: "a1", role: "assistant", timestamp: 4000, omitted: "too-large", omittedBytes: Buffer.byteLength(`${wide}\n`) });
  // 图先拿掉再量：大图本身不会让一行变成占位
  const image = JSON.stringify({ id: "u2", role: "user", content: [{ type: "image", data: "A".repeat(LIMIT * 2), mimeType: "image/png" }], timestamp: 5000 });
  const scrubbed = JSON.parse(mirrorLine(image) ?? "null") as { content: Record<string, unknown>[] };
  assert.equal(scrubbed.content[0]?.["omitted"], "not-synced");
});
