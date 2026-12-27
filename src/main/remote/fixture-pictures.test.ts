import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { isPersonPictureBytes, PERSON_PICTURE_SIZE, type PersonPictures } from "../../shared/remote-pictures.ts";
import { PersonPicturesFixture, RemoteChatFixture, remoteFixture } from "./fixture.ts";

test("合成头像：Sam Lee 在他所在的每台互联电脑上都有图，是 96×96 的 PNG；别人没有", () => {
  const view = new PersonPicturesFixture(() => undefined).view();
  assert.equal(view.mine, null);
  const hosts = view.people.map((p) => p.host).sort();
  assert.deepEqual(hosts, ["gpu-lab", "gpubox", "studio"]);
  const ids = new Set(view.people.map((p) => p.personId));
  assert.equal(ids.size, 1);
  const bytes = Buffer.from(view.people[0]?.bytes ?? []);
  assert.ok(isPersonPictureBytes(bytes));
  assert.equal(bytes.readUInt32BE(16), PERSON_PICTURE_SIZE);
  assert.equal(bytes.readUInt32BE(20), PERSON_PICTURE_SIZE);
  const idat = bytes.indexOf("IDAT");
  const pixels = inflateSync(bytes.subarray(idat + 4, idat + 4 + bytes.readUInt32BE(idat - 4)));
  assert.equal(pixels.length, PERSON_PICTURE_SIZE * (1 + PERSON_PICTURE_SIZE * 3));
  const gpubox = remoteFixture("full", Date.now()).workspaces.find((w) => w.host === "gpubox");
  const sam = gpubox?.sessions.find((s) => s.author?.name === "Sam Lee")?.author;
  assert.ok(sam !== undefined && sam !== null && ids.has(sam.id));
});

test("合成头像：我换图、去掉图都推一份；不合格的字节不收", async () => {
  const pushed: PersonPictures[] = [];
  const fixture = new PersonPicturesFixture((p) => pushed.push(p));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
  assert.ok((await fixture.setMine(png)).ok);
  assert.deepEqual(Buffer.from(fixture.view().mine ?? []), png);
  assert.equal((await fixture.setMine(Buffer.from("<svg/>"))).ok, false);
  assert.ok((await fixture.clearMine()).ok);
  assert.equal(fixture.view().mine, null);
  assert.deepEqual(pushed.map((p) => p.mine === null), [false, true]);
});

test("合成头像：我的图存在文件里，重启（新建一个）还在；去掉了重启也没有", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbita-fixture-picture-"));
  try {
    const file = join(dir, "remote-picture-fixture.bin");
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 2)]);
    await new PersonPicturesFixture(() => undefined, file).setMine(png);
    const again = new PersonPicturesFixture(() => undefined, file);
    assert.deepEqual(Buffer.from(again.view().mine ?? []), png);
    await again.clearMine();
    assert.equal(new PersonPicturesFixture(() => undefined, file).view().mine, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("合成会话：DINOv2 那条的四轮回答依次是 Opus、Opus（先跑了一步工具）、Sonnet、没写模型", () => {
  const dino = remoteFixture("full", Date.now())
    .workspaces.flatMap((w) => w.sessions)
    .find((s) => s.title.startsWith("确认最近邻用 DINOv2"));
  assert.ok(dino !== undefined);
  const read = new RemoteChatFixture("full").read({ host: dino.host, dir: dino.dir, sessionId: dino.id }, undefined);
  assert.ok(read.ok);
  const replies: string[][] = [];
  for (const record of read.records) {
    if (record.role === "user") replies.push([]);
    else if (record.role === "assistant") replies.at(-1)?.push(record.model.id);
  }
  assert.deepEqual(replies, [["claude-opus-4-5"], ["claude-opus-4-5", "claude-opus-4-5"], ["claude-sonnet-4-5"], ["unknown"]]);
});
