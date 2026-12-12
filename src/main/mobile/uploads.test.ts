import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOBILE_UPLOAD, type UploadChunkParams } from "../../shared/mobile.ts";
import { MobileUploads, type UploadCreateOutcome } from "./uploads.ts";

const DEVICE = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

let dir = "";
let uploads: MobileUploads;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-mobile-uploads-"));
  uploads = new MobileUploads({ rootDir: join(dir, "mobile-uploads"), now: () => 1_000 });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function created(outcome: UploadCreateOutcome): string {
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.message);
  if (!outcome.ok) throw new Error("unreachable");
  return outcome.uploadId;
}

/** 按 `MOBILE_UPLOAD.chunkBytes`（32 KiB）一片把 `bytes` 推完 */
async function pushAll(uploadId: string, bytes: Buffer, deviceId = DEVICE): Promise<void> {
  for (let offset = 0; offset < bytes.length; offset += MOBILE_UPLOAD.chunkBytes) {
    const slice = bytes.subarray(offset, Math.min(offset + MOBILE_UPLOAD.chunkBytes, bytes.length));
    const outcome = await uploads.chunk(deviceId, { uploadId, offset, bytes: slice.toString("base64") });
    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.message);
  }
}

describe("create", () => {
  test("拿到 32 位小写十六进制的 id，暂存目录建好", async () => {
    const outcome = await uploads.create(DEVICE, { name: "photo.png", mime: "image/png", size: 10 });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.match(outcome.uploadId, MOBILE_UPLOAD.idPattern);
    assert.equal(outcome.uploadId.length, 32);
    const info = await stat(join(dir, "mobile-uploads", outcome.uploadId));
    assert.equal(info.isDirectory(), true);
  });

  test("文件名只接受单纯的文件名：路径穿越 / 绝对路径 / 盘符 / 控制字符都拒", async () => {
    const badNames = [
      "../evil.txt",
      "..\\evil.txt",
      "a/b.txt",
      "a\\b.txt",
      "/etc/passwd",
      "C:\\Windows\\evil.txt",
      "C:/Windows/evil.txt",
      "..",
      ".",
      "a\u0000b",
      "a\u001fb",
      "",
      "x".repeat(MOBILE_UPLOAD.nameMax + 1),
    ];
    for (const name of badNames) {
      const outcome = await uploads.create(DEVICE, { name, mime: "text/plain", size: 4 });
      assert.equal(outcome.ok, false, name);
      assert.equal(outcome.ok === false ? outcome.code : null, "bad_request", name);
    }
    // `..` 只是子串、不是整段时不算穿越（磁盘上这个名字合法）
    assert.equal((await uploads.create(DEVICE, { name: "a..b.txt", mime: "text/plain", size: 4 })).ok, true);
  });

  test("大小与 MIME 的边界", async () => {
    assert.equal((await uploads.create(DEVICE, { name: "a", mime: "", size: 1 })).ok, true);
    const zero = await uploads.create(DEVICE, { name: "a", mime: "", size: 0 });
    assert.equal(zero.ok === false ? zero.code : null, "bad_request");
    const big = await uploads.create(DEVICE, { name: "a", mime: "", size: MOBILE_UPLOAD.maxBytes + 1 });
    assert.equal(big.ok === false ? big.code : null, "bad_request");
    const mime = await uploads.create(DEVICE, { name: "a", mime: "m".repeat(MOBILE_UPLOAD.mimeMax + 1), size: 1 });
    assert.equal(mime.ok === false ? mime.code : null, "too_large");
  });

  test("同一设备最多 10 个未完成上传，超出 busy；别的设备不受影响", async () => {
    for (let i = 0; i < MOBILE_UPLOAD.maxPendingPerDevice; i += 1) {
      assert.equal((await uploads.create(DEVICE, { name: `f${i}.txt`, mime: "text/plain", size: 1 })).ok, true);
    }
    const eleventh = await uploads.create(DEVICE, { name: "f.txt", mime: "text/plain", size: 1 });
    assert.equal(eleventh.ok === false ? eleventh.code : null, "busy");
    assert.equal((await uploads.create(OTHER, { name: "f.txt", mime: "text/plain", size: 1 })).ok, true);
  });
});

describe("chunk", () => {
  test("按顺序追加，received 从 0 加到最后一片", async () => {
    const id = created(await uploads.create(DEVICE, { name: "a.txt", mime: "text/plain", size: 6 }));
    const first = await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: Buffer.from("abc").toString("base64") });
    assert.deepEqual(first, { ok: true, received: 3 });
    const second = await uploads.chunk(DEVICE, { uploadId: id, offset: 3, bytes: Buffer.from("def").toString("base64") });
    assert.deepEqual(second, { ok: true, received: 6 });
    assert.equal(await readFile(join(dir, "mobile-uploads", id, "a.txt"), "utf8"), "abcdef");
  });

  test("偏移不对（乱序 / 空洞）回 bad_request，字节不落盘", async () => {
    const id = created(await uploads.create(DEVICE, { name: "a.txt", mime: "text/plain", size: 6 }));
    await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: Buffer.from("abc").toString("base64") });
    const wrong = await uploads.chunk(DEVICE, { uploadId: id, offset: 4, bytes: Buffer.from("def").toString("base64") });
    assert.equal(wrong.ok === false ? wrong.code : null, "bad_request");
    const restart = await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: Buffer.from("xy").toString("base64") });
    assert.equal(restart.ok === false ? restart.code : null, "bad_request");
    assert.equal(await readFile(join(dir, "mobile-uploads", id, "a.txt"), "utf8"), "abc");
  });

  test("超过 create 时报的 size 回 too_large", async () => {
    const id = created(await uploads.create(DEVICE, { name: "a.txt", mime: "text/plain", size: 2 }));
    const outcome = await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: Buffer.from("abcd").toString("base64") });
    assert.equal(outcome.ok === false ? outcome.code : null, "too_large");
  });

  test("一片超过 32 KiB 或不是规范 base64：bad_request", async () => {
    const id = created(await uploads.create(DEVICE, { name: "a.bin", mime: "application/octet-stream", size: 200 * 1024 }));
    const tooBig = await uploads.chunk(DEVICE, {
      uploadId: id,
      offset: 0,
      bytes: Buffer.alloc(MOBILE_UPLOAD.chunkBytes + 1).toString("base64"),
    });
    assert.equal(tooBig.ok === false ? tooBig.code : null, "bad_request");
    const empty = await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: "" });
    assert.equal(empty.ok === false ? empty.code : null, "bad_request");
    const junk = await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: "!!!" });
    assert.equal(junk.ok === false ? junk.code : null, "bad_request");
    // 规范形：带冗余位的 base64 也拒
    const nonCanonical = await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: "AB==" });
    assert.equal(nonCanonical.ok === false ? nonCanonical.code : null, "bad_request");
  });

  test("跨设备看不到别人的上传：not_found", async () => {
    const id = created(await uploads.create(DEVICE, { name: "a.txt", mime: "text/plain", size: 3 }));
    const foreign = await uploads.chunk(OTHER, { uploadId: id, offset: 0, bytes: Buffer.from("abc").toString("base64") });
    assert.equal(foreign.ok === false ? foreign.code : null, "not_found");
    const claim = await uploads.claim(OTHER, [id]);
    assert.equal(claim.ok === false ? claim.code : null, "not_found");
    // 原设备照常
    assert.equal((await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: Buffer.from("abc").toString("base64") })).ok, true);
  });

  test("未知 / 不合法的 uploadId：not_found / bad_request", async () => {
    const unknown = await uploads.chunk(DEVICE, { uploadId: "0".repeat(32), offset: 0, bytes: "YQ==" });
    assert.equal(unknown.ok === false ? unknown.code : null, "not_found");
    const malformed = await uploads.chunk(DEVICE, { uploadId: "NOT-AN-ID", offset: 0, bytes: "YQ==" } as UploadChunkParams);
    assert.equal(malformed.ok === false ? malformed.code : null, "bad_request");
  });
});

describe("claim 与 discard", () => {
  test("全部收齐才 claim；图片给 base64，其它按 file 给路径，名字不参与路径", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const imageId = created(await uploads.create(DEVICE, { name: "shot.png", mime: "image/png", size: png.length }));
    await pushAll(imageId, png);
    const textId = created(await uploads.create(DEVICE, { name: "notes.txt", mime: "text/plain", size: 5 }));
    await pushAll(textId, Buffer.from("hello"));

    const claimed = await uploads.claim(DEVICE, [imageId, textId]);
    assert.equal(claimed.ok, true);
    if (!claimed.ok) return;
    assert.equal(claimed.uploads.length, 2);
    const [image, file] = claimed.uploads;
    assert.deepEqual(
      { name: image?.name, mime: image?.mime, size: image?.size, kind: image?.kind },
      { name: "shot.png", mime: "image/png", size: png.length, kind: "image" },
    );
    assert.equal(image?.data, png.toString("base64"));
    assert.equal(image?.path, join(dir, "mobile-uploads", imageId, "shot.png"));
    assert.deepEqual(
      { name: file?.name, mime: file?.mime, size: file?.size, kind: file?.kind, data: file?.data },
      { name: "notes.txt", mime: "text/plain", size: 5, kind: "file", data: undefined },
    );
    assert.equal(file?.path, join(dir, "mobile-uploads", textId, "notes.txt"));
    assert.equal(await readFile(file?.path ?? "", "utf8"), "hello");
  });

  test("四种图片 MIME 都算 image；其它 MIME 算 file", async () => {
    const cases: [string, "image" | "file"][] = [
      ["image/png", "image"],
      ["image/jpeg", "image"],
      ["image/gif", "image"],
      ["image/webp", "image"],
      ["image/svg+xml", "file"],
      ["application/pdf", "file"],
      ["", "file"],
    ];
    for (const [mime, kind] of cases) {
      const id = created(await uploads.create(DEVICE, { name: "x", mime, size: 1 }));
      await pushAll(id, Buffer.from([1]));
      const claimed = await uploads.claim(DEVICE, [id]);
      assert.equal(claimed.ok, true, mime);
      if (!claimed.ok) continue;
      assert.equal(claimed.uploads[0]?.kind, kind, mime);
      if (kind === "image") assert.equal(claimed.uploads[0]?.data, Buffer.from([1]).toString("base64"));
      else assert.equal(claimed.uploads[0]?.data, undefined);
      await uploads.discard([id]);
    }
  });

  test("没传完 / 重复 id / 超过 10 个 / 空数组", async () => {
    const id = created(await uploads.create(DEVICE, { name: "a.txt", mime: "text/plain", size: 4 }));
    await uploads.chunk(DEVICE, { uploadId: id, offset: 0, bytes: Buffer.from("ab").toString("base64") });
    const incomplete = await uploads.claim(DEVICE, [id]);
    assert.equal(incomplete.ok === false ? incomplete.code : null, "bad_request");

    const full = created(await uploads.create(DEVICE, { name: "b.txt", mime: "text/plain", size: 1 }));
    await pushAll(full, Buffer.from("x"));
    const duplicate = await uploads.claim(DEVICE, [full, full]);
    assert.equal(duplicate.ok === false ? duplicate.code : null, "bad_request");

    const tooMany = await uploads.claim(DEVICE, Array.from({ length: MOBILE_UPLOAD.maxIdsPerStart + 1 }, () => full));
    assert.equal(tooMany.ok === false ? tooMany.code : null, "too_large");

    assert.deepEqual(await uploads.claim(DEVICE, []), { ok: true, uploads: [] });
  });

  test("图片超过 10MB 在 claim 时 too_large（文件没有这条）", async () => {
    const size = MOBILE_UPLOAD.imageMaxBytes + 1;
    const imageId = created(await uploads.create(DEVICE, { name: "huge.png", mime: "image/png", size }));
    await pushAll(imageId, Buffer.alloc(size, 1));
    const outcome = await uploads.claim(DEVICE, [imageId]);
    assert.equal(outcome.ok === false ? outcome.code : null, "too_large");

    // 同样大小的文件可以（受 maxBytes 约束，不受 imageMaxBytes 约束）
    const fileId = created(await uploads.create(DEVICE, { name: "huge.bin", mime: "application/octet-stream", size }));
    await pushAll(fileId, Buffer.alloc(size, 2));
    assert.equal((await uploads.claim(DEVICE, [fileId])).ok, true);
  });

  test("discard 删目录与条目；再 claim 是 not_found；重复 discard 不报错", async () => {
    const id = created(await uploads.create(DEVICE, { name: "a.txt", mime: "text/plain", size: 1 }));
    await pushAll(id, Buffer.from("x"));
    const path = join(dir, "mobile-uploads", id);
    assert.equal((await stat(path)).isDirectory(), true);
    await uploads.discard([id]);
    await assert.rejects(stat(path));
    assert.equal(uploads.pendingCount, 0);
    const again = await uploads.claim(DEVICE, [id]);
    assert.equal(again.ok === false ? again.code : null, "not_found");
    await uploads.discard([id]);
  });

  test("新实例会清空上一进程留下的暂存（进程退出即丢）", async () => {
    const id = created(await uploads.create(DEVICE, { name: "a.txt", mime: "text/plain", size: 1 }));
    await pushAll(id, Buffer.from("x"));
    const cold = new MobileUploads({ rootDir: join(dir, "mobile-uploads") });
    const next = created(await cold.create(DEVICE, { name: "b.txt", mime: "text/plain", size: 1 }));
    await assert.rejects(stat(join(dir, "mobile-uploads", id)));
    assert.equal((await cold.chunk(DEVICE, { uploadId: next, offset: 0, bytes: "eA==" })).ok, true);
  });
});
