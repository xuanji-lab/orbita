import { describe, test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { PERSON_PICTURE_MAX_BYTES } from "../../../../shared/remote-pictures.ts";
import { centreSquare, encodeWithin, pickPictureFile, preparePicture, PICTURE_INPUT_MAX_BYTES } from "./person-picture-image.ts";

describe("头像图的裁剪与编码", () => {
  test("取正中的正方形", () => {
    deepStrictEqual(centreSquare(400, 300), { sx: 50, sy: 0, side: 300 });
    deepStrictEqual(centreSquare(300, 401), { sx: 0, sy: 50, side: 300 });
    deepStrictEqual(centreSquare(96, 96), { sx: 0, sy: 0, side: 96 });
  });

  test("几个文件里取头一个认得的；都不认得给头一个；没有是 null", () => {
    strictEqual(pickPictureFile([{ type: "text/plain" }, { type: "image/webp" }])?.type, "image/webp");
    strictEqual(pickPictureFile([{ type: "image/svg+xml" }, { type: "image/gif" }])?.type, "image/svg+xml");
    strictEqual(pickPictureFile([]), null);
  });

  test("编出来超上限就降质量；都超了是 null", async () => {
    const tried: number[] = [];
    const webp = (size: number): Uint8Array => {
      const bytes = new Uint8Array(size);
      bytes.set(new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBP"));
      return bytes;
    };
    const fits = await encodeWithin(async (quality) => {
      tried.push(quality);
      return webp(quality > 0.6 ? PERSON_PICTURE_MAX_BYTES + 1 : 1000);
    });
    strictEqual(fits?.length, 1000);
    deepStrictEqual(tried, [0.86, 0.72, 0.55]);
    strictEqual(await encodeWithin(async () => webp(PERSON_PICTURE_MAX_BYTES + 1)), null);
    strictEqual(await encodeWithin(async () => null), null);
  });

  test("不认得的格式（SVG）不解码就拒；太大的原图不读就拒", async () => {
    deepStrictEqual(await preparePicture(new Blob(["<svg xmlns='http://www.w3.org/2000/svg'/>"], { type: "image/png" })), { ok: false, problem: "format" });
    const huge = { size: PICTURE_INPUT_MAX_BYTES + 1, arrayBuffer: () => Promise.reject(new Error("should not read")) } as unknown as Blob;
    deepStrictEqual(await preparePicture(huge), { ok: false, problem: "too-large" });
  });
});
