import { describe, test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { PERSON_PICTURE_MAX_BYTES } from "../../../../shared/remote-pictures.ts";
import { pictureOf, pictureUrlsOf } from "./person-picture-urls.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 4, 5]);
const SVG = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>");
const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const JORDAN = "c".repeat(32);

function maker(): { made: string[]; make: (bytes: Uint8Array, mime: string) => string } {
  const made: string[] = [];
  return { made, make: (_bytes, mime) => { const url = `blob:test/${made.length}-${mime}`; made.push(url); return url; } };
}

describe("pictureUrlsOf：只给查过的字节造 URL", () => {
  test("我的、同事的各一个 URL，按互联电脑 + 身份 id 查", () => {
    const { make } = maker();
    const urls = pictureUrlsOf({ mine: PNG, people: [{ host: "gpubox", personId: SAM, bytes: JPEG }] }, make);
    strictEqual(urls.mine, "blob:test/0-image/png");
    strictEqual(urls.of("gpubox", SAM), "blob:test/1-image/jpeg");
    strictEqual(urls.of("labbox", SAM), undefined);
    deepStrictEqual(urls.urls, ["blob:test/0-image/png", "blob:test/1-image/jpeg"]);
  });

  test("SVG、超上限的、不认得的字节不造 URL：画首字", () => {
    const { made, make } = maker();
    const big = new Uint8Array(PERSON_PICTURE_MAX_BYTES + 1);
    big.set(PNG);
    const urls = pictureUrlsOf(
      { mine: SVG, people: [{ host: "gpubox", personId: SAM, bytes: big }, { host: "gpubox", personId: JORDAN, bytes: SVG }] },
      make,
    );
    strictEqual(urls.mine, null);
    strictEqual(urls.of("gpubox", SAM), undefined);
    strictEqual(urls.of("gpubox", JORDAN), undefined);
    deepStrictEqual(made, []);
  });

  test("pictureOf：我在哪台上都画本机那一份；别人按名单", () => {
    const { make } = maker();
    const urls = pictureUrlsOf({ mine: PNG, people: [{ host: "gpubox", personId: SAM, bytes: JPEG }, { host: "gpubox", personId: ME, bytes: JPEG }] }, make);
    strictEqual(pictureOf(urls, "gpubox", ME, ME), urls.mine);
    strictEqual(pictureOf(urls, "labbox", ME, ME), urls.mine);
    strictEqual(pictureOf(urls, "gpubox", SAM, ME), urls.of("gpubox", SAM));
    strictEqual(pictureOf(urls, "gpubox", JORDAN, ME), undefined);
    const none = pictureUrlsOf({ mine: null, people: [] }, make);
    strictEqual(pictureOf(none, "gpubox", ME, ME), undefined);
  });
});
