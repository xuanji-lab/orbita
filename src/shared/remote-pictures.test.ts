import { describe, test } from "node:test";
import { strictEqual } from "node:assert/strict";
import { isPersonPictureBytes, PERSON_PICTURE_MAX_BYTES, personPictureFormat, personPictureMime } from "./remote-pictures.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const WEBP = new TextEncoder().encode("RIFF\u0010\u0000\u0000\u0000WEBPVP8 ");

describe("personPictureFormat", () => {
  test("认三种文件头", () => {
    strictEqual(personPictureFormat(PNG), "png");
    strictEqual(personPictureFormat(JPEG), "jpeg");
    strictEqual(personPictureFormat(WEBP), "webp");
  });

  test("SVG、GIF、RIFF 里装的不是 WebP、截断的头都不认", () => {
    strictEqual(personPictureFormat(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
    strictEqual(personPictureFormat(new TextEncoder().encode("GIF89a")), null);
    strictEqual(personPictureFormat(new TextEncoder().encode("RIFF\u0010\u0000\u0000\u0000WAVEfmt ")), null);
    strictEqual(personPictureFormat(PNG.slice(0, 7)), null);
    strictEqual(personPictureFormat(JPEG.slice(0, 2)), null);
    strictEqual(personPictureFormat(new Uint8Array()), null);
  });

  test("MIME 与格式一一对应", () => {
    strictEqual(personPictureMime("png"), "image/png");
    strictEqual(personPictureMime("jpeg"), "image/jpeg");
    strictEqual(personPictureMime("webp"), "image/webp");
  });
});

describe("isPersonPictureBytes", () => {
  test("认得的格式、不超上限才算", () => {
    strictEqual(isPersonPictureBytes(PNG), true);
    const atCap = new Uint8Array(PERSON_PICTURE_MAX_BYTES);
    atCap.set(JPEG);
    strictEqual(isPersonPictureBytes(atCap), true);
    const over = new Uint8Array(PERSON_PICTURE_MAX_BYTES + 1);
    over.set(JPEG);
    strictEqual(isPersonPictureBytes(over), false);
  });

  test("不是字节数组的一律不算", () => {
    strictEqual(isPersonPictureBytes("data:image/png;base64,iVBORw0KGgo="), false);
    strictEqual(isPersonPictureBytes([0x89, 0x50, 0x4e, 0x47]), false);
    strictEqual(isPersonPictureBytes(null), false);
    strictEqual(isPersonPictureBytes(PNG.buffer), false);
  });
});
