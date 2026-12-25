import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteRecord, RemoteSessionSummary } from "../../shared/remote-sessions.ts";
import { LONG_SWEEP_TURNS, RemoteChatFixture, remoteFixture } from "./fixture.ts";
import { longSweepLines, pictureSessionLines } from "./fixture-transcripts.ts";

const PNG_SIGNATURE = "89504e470d0a1a0a";

function sessionTitled(prefix: string): RemoteSessionSummary {
  const found = remoteFixture("full", Date.now())
    .workspaces.flatMap((w) => w.sessions)
    .find((s) => s.title.startsWith(prefix));
  assert.ok(found !== undefined, `fixture 里没有「${prefix}」`);
  return found;
}

function readAll(summary: RemoteSessionSummary): RemoteRecord[] {
  const chat = new RemoteChatFixture("full");
  const ref = { host: summary.host, dir: summary.dir, sessionId: summary.id, ...(summary.origin === undefined ? {} : { mirror: { linkId: summary.origin.linkId } }) };
  const read = chat.read(ref, undefined);
  assert.ok(read.ok, JSON.stringify(read));
  return read.records;
}

function imagesOf(record: RemoteRecord): { data: string; mimeType: string; omitted?: unknown }[] {
  if (record.role !== "user" && record.role !== "tool") return [];
  return record.content.filter((block) => block.type === "image");
}

function textOf(record: RemoteRecord): string {
  if (record.role !== "user" && record.role !== "assistant") return "";
  return record.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

test("3000 轮的长会话：我的、在互联电脑上，每一轮都在，一读就是全部，没有折叠", () => {
  assert.equal(LONG_SWEEP_TURNS, 3000);
  const summary = sessionTitled("扫一遍采样超参");
  assert.equal(summary.origin, undefined);
  assert.equal(summary.author?.name, "Alex Lin");
  const records = readAll(summary);
  const users = records.filter((r) => r.role === "user");
  assert.equal(users.length, 3000);
  assert.match(textOf(users[0]!), /^第 1 组：/);
  assert.match(textOf(users[2999]!), /^第 3000 组：/);
  assert.equal(records.filter((r) => r.role === "tool").length, 3000);
  assert.ok(!records.some((r) => r.role === "compacted" || Reflect.get(r, "omitted") !== undefined));
});

test("长会话的行就是 Claude Code 写的样子：每块一行、工具结果带 toolUseResult", () => {
  const lines = longSweepLines("aaaaaaaa-0000-4000-8000-000000000001", "/home/shared/generative-models", 2, Date.now()).map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    lines.map((l) => l["type"]),
    ["user", "assistant", "assistant", "user", "assistant", "user", "assistant", "assistant", "user", "assistant"],
  );
  assert.ok(lines.every((l, i) => i === 0 || l["parentUuid"] === lines[i - 1]?.["uuid"]));
  assert.ok(lines[3]?.["toolUseResult"] !== undefined);
});

test("互联电脑上带图的会话：用户粘贴的图与 Read 读到的图都带着数据（真 PNG），经 Claude Code 的图块翻过来", () => {
  const lines = pictureSessionLines("bbbbbbbb-0000-4000-8000-000000000002", "/home/shared/generative-models", Date.now());
  const parsed = lines.map((line) => JSON.parse(line) as { type: string; isMeta?: boolean; message: { content: unknown }; toolUseResult?: { type?: string; file?: { base64?: string } } });
  const pasted = parsed[0]?.message.content as { type: string; source?: { type: string; media_type: string; data: string } }[];
  assert.deepEqual(pasted.map((b) => b.type), ["image", "image", "text"]);
  assert.equal(pasted[0]?.source?.type, "base64");
  assert.equal(parsed[1]?.isMeta, true, "粘贴图后的尺寸说明是 isMeta 行，不显示");
  const readResults = parsed.filter((l) => l.toolUseResult?.type === "image");
  assert.equal(readResults.length, 2);
  for (const l of readResults) assert.ok((l.toolUseResult?.file?.base64 ?? "").length > 1000);

  const records = readAll(sessionTitled("看几张采样图"));
  const userImages = records.filter((r) => r.role === "user").flatMap(imagesOf);
  const toolImages = records.filter((r) => r.role === "tool").flatMap(imagesOf);
  assert.equal(userImages.length, 2);
  assert.equal(toolImages.length, 2);
  for (const image of [...userImages, ...toolImages]) {
    assert.equal(image.mimeType, "image/png");
    assert.equal(Buffer.from(image.data, "base64").subarray(0, 8).toString("hex"), PNG_SIGNATURE);
    assert.equal(image.omitted, undefined);
  }
  assert.ok(!records.some((r) => textOf(r).includes("Multiply coordinates")), "isMeta 的尺寸说明不进对话");
});

test("队友本地会话的副本：本地有的图在上传那一步被拿掉，标 not-synced，署名是 Sam Lee", () => {
  const summary = sessionTitled("这三张 loss 曲线截图");
  assert.equal(summary.author?.name, "Sam Lee");
  assert.ok(summary.origin !== undefined);
  const records = readAll(summary);
  const images = records.flatMap(imagesOf);
  assert.equal(images.length, 4);
  for (const image of images) {
    assert.equal(image.data, "");
    assert.equal(image.omitted, "not-synced");
  }
  assert.ok(!JSON.stringify(records).includes("iVBORw0KGgo"), "副本里不该有任何图片数据");
});
