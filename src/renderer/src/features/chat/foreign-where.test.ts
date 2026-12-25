import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { isUncachedImage, missingImagesText, UNCACHED_IMAGE, type ForeignTranscript, type MissingImagesText } from "./foreign-where.ts";

const NOT_SYNCED = { type: "image", data: "", mimeType: "image/png", omitted: "not-synced" };
const NOT_CACHED = { type: "image", data: "", mimeType: "image/png", omitted: "not-cached" };
const SAM: ForeignTranscript = { kind: "mirror", owner: "Sam Lee", mine: false };
const CLOUD: ForeignTranscript = { kind: "cloud", host: "gpubox" };

function say(line: MissingImagesText, m: typeof en): string {
  if (line.kind === "stayed") return m.remoteMirror.imagesStayed(line.count, line.where);
  if (line.kind === "uncached") return m.remoteMirror.imagesUncached(line.count, line.host);
  return m.remoteMirror.image;
}

describe("没有数据的图说什么", () => {
  test("队友副本里没上传的图：一句话，带上主人的名字", () => {
    const lines = missingImagesText([NOT_SYNCED], SAM, zh);
    assert.deepEqual(lines, [{ kind: "stayed", count: 1, where: "在 Sam Lee 的电脑上" }]);
    assert.equal(say(lines[0]!, zh), "这张图片留在 Sam Lee 的电脑上，没有同步过来");
    assert.equal(say(missingImagesText([NOT_SYNCED], SAM, en)[0]!, en), "This picture stayed on Sam Lee's computer and was not synced");
  });

  test("一处里有几张：合成一句，说张数", () => {
    const lines = missingImagesText([NOT_SYNCED, NOT_SYNCED, NOT_SYNCED], SAM, zh);
    assert.equal(lines.length, 1);
    assert.equal(say(lines[0]!, zh), "这 3 张图片留在 Sam Lee 的电脑上，没有同步过来");
    assert.equal(say(missingImagesText([NOT_SYNCED, NOT_SYNCED], SAM, en)[0]!, en), "These 2 pictures stayed on Sam Lee's computer and were not synced");
  });

  test("我另一台电脑的副本、查不到主人的副本：各说各的地方", () => {
    assert.equal(say(missingImagesText([NOT_SYNCED], { kind: "mirror", owner: null, mine: true }, zh)[0]!, zh), "这张图片留在你的另一台电脑上，没有同步过来");
    assert.equal(say(missingImagesText([NOT_SYNCED], { kind: "mirror", owner: null, mine: false }, zh)[0]!, zh), "这张图片留在主人自己的电脑上，没有同步过来");
  });

  test("互联电脑上的会话从本机缓存打开时：不说图在别人那里，说读到就有", () => {
    assert.ok(isUncachedImage(NOT_CACHED));
    assert.ok(!isUncachedImage(NOT_SYNCED));
    const lines = missingImagesText([NOT_CACHED, NOT_CACHED], CLOUD, zh);
    assert.deepEqual(lines, [{ kind: "uncached", count: 2, host: "gpubox" }]);
    assert.equal(say(lines[0]!, zh), "这 2 张图片不存在本机，读到 gpubox 上的会话后显示");
    assert.ok(!say(lines[0]!, zh).includes("留在"));
    assert.equal(say(missingImagesText([NOT_CACHED], CLOUD, en)[0]!, en), "This picture isn't kept on this computer; it appears once the session is read from gpubox");
  });

  test("缓存不存图时打的标记与这里认的是同一个（view-cache.ts 在主进程，按源码文本对）", () => {
    const viewCache = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../../main/remote/view-cache.ts"), "utf8");
    assert.match(viewCache, new RegExp(`const IMAGE_NOT_CACHED = "${UNCACHED_IMAGE}";`));
    assert.match(viewCache, /omitted: IMAGE_NOT_CACHED/);
  });

  test("两种混在一处：两句，先说缓存的；不是外来记录时退回通用的一句", () => {
    assert.deepEqual(
      missingImagesText([NOT_SYNCED, NOT_CACHED], CLOUD, zh).map((line) => line.kind),
      ["uncached", "stayed"],
    );
    assert.deepEqual(missingImagesText([NOT_SYNCED], null, zh), [{ kind: "unknown", count: 1 }]);
    assert.deepEqual(missingImagesText([NOT_CACHED], SAM, zh), [{ kind: "unknown", count: 1 }]);
    assert.deepEqual(missingImagesText([], SAM, zh), []);
  });
});

// 仓里没有 renderer 组件测试设施：画法按源码文本钉住——每处没有数据的图都交给 MissingImages，MissingImages 按上面的结论说话
describe("对话里的接线", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const chatView = readFileSync(join(here, "ChatView.tsx"), "utf8");
  const foreign = readFileSync(join(here, "foreign-transcript.tsx"), "utf8");

  test("用户消息、工具结果、show_image 画廊、截图缩略都用 MissingImages，不再有只写「图片没有同步」的小签", () => {
    assert.equal((chatView.match(/<MissingImages images=\{missing\} \/>/g) ?? []).length, 4);
    assert.ok(chatView.includes("<MissingImages images={[shotThumb]} />"));
    assert.ok(!/<NotSyncedImages?\b/.test(chatView));
  });

  test("MissingImages 按 missingImagesText 的结论选句子", () => {
    const component = foreign.slice(foreign.indexOf("export function MissingImages("));
    assert.match(component, /missingImagesText\(props\.images, foreign, t\)/);
    assert.match(component, /t\.remoteMirror\.imagesStayed\(line\.count, line\.where\)/);
    assert.match(component, /t\.remoteMirror\.imagesUncached\(line\.count, line\.host\)/);
  });
});
