import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { applyWrite, createDeck } from "../../shared/slides-ops.ts";
import { parseDeck, serializeDeck } from "../../shared/slides.ts";
import { renderDeckDocument } from "../../shared/slides-render.ts";
import { buildPptx, type PptxAsset } from "./pptx.ts";
import { loadAssets, loadDeck, MAX_EXPORT_ASSET_COUNT } from "./export-assets.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-export-assets-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function deckWith(srcs: string[], text = "<b>首页文本</b>") {
  return applyWrite(createDeck({ title: "导出测试" }), [
    {
      at: 1,
      elements: [
        { kind: "text", html: text, x: 80, y: 60, w: 500, h: 100 },
        ...srcs.map((src) => ({ kind: "image", src, x: 600, y: 60, w: 320, h: 180 })),
      ],
    },
  ]).deck;
}

async function zipOf(assets: Map<string, PptxAsset>): Promise<JSZip> {
  const deck = deckWith([...assets.keys()]);
  return JSZip.loadAsync(await buildPptx(deck, { basicFonts: false, assets }));
}

async function mediaNames(zip: JSZip): Promise<string[]> {
  return Object.keys(zip.files).filter((name) => name.startsWith("ppt/media/") && !zip.files[name]?.dir);
}

describe("导出资产校验", () => {
  it("P0-1 文本改名图片：魔数校验不进资源表，也不进 PPTX；伪造 PptxAsset 也被拒绝", async () => {
    const deckDir = await mkdtemp(join(dir, "fake-"));
    await mkdir(join(deckDir, "fake.assets"));
    await writeFile(join(deckDir, "fake.assets", "fake.png"), "this is plain text, not a png");
    const deck = deckWith(["fake.assets/fake.png"]);
    const assets = await loadAssets(deck, deckDir);
    assert.equal(assets.size, 0);
    const zip = await JSZip.loadAsync(await buildPptx(deck, { basicFonts: false, assets }));
    assert.deepEqual(await mediaNames(zip), []);
    assert.match(await (zip.file("ppt/slides/slide1.xml") as JSZip.JSZipObject).async("string"), /fake\.png/);

    const forged = new Map<string, PptxAsset>([
      ["fake.assets/fake.png", { bytes: Buffer.from("plain text pretending to be png"), info: { format: "png", width: 10, height: 10 } }],
    ]);
    const forgedZip = await zipOf(forged);
    assert.deepEqual(await mediaNames(forgedZip), []);
  });

  it("P0-2 20 张 25MB 图片：按 stat 预检拒绝，不读进内存", async () => {
    const deckDir = await mkdtemp(join(dir, "large-"));
    const assetsDir = join(deckDir, "large.assets");
    await mkdir(assetsDir);
    const base = join(assetsDir, "base.png");
    const size = 25 * 1024 * 1024;
    await writeFile(base, Buffer.alloc(size));
    const srcs: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const name = `img-${i}.png`;
      await link(base, join(assetsDir, name));
      srcs.push(`large.assets/${name}`);
    }
    const deck = deckWith(srcs);
    const before = process.memoryUsage().rss;
    await assert.rejects(() => loadAssets(deck, deckDir), /总大小超出上限/);
    const delta = process.memoryUsage().rss - before;
    assert.ok(delta < 128 * 1024 * 1024, `预检不该把图片读进内存（RSS 增加 ${Math.round(delta / 1024 / 1024)} MB）`);
  });

  it("P0-2 总张数超上限同样拒绝", async () => {
    const deckDir = await mkdtemp(join(dir, "many-"));
    const assetsDir = join(deckDir, "many.assets");
    await mkdir(assetsDir);
    const base = join(assetsDir, "base.png");
    await writeFile(base, PNG);
    const srcs: string[] = [];
    for (let i = 0; i <= MAX_EXPORT_ASSET_COUNT; i += 1) {
      const name = `img-${i}.png`;
      await link(base, join(assetsDir, name));
      srcs.push(`many.assets/${name}`);
    }
    await assert.rejects(() => loadAssets(deckWith(srcs), deckDir), /图片太多/);
  });

  it("P0-3 deck 读取容忍 UTF-8 BOM，首页文本不丢且不改原文", async () => {
    const deck = deckWith([], "<b>首页文本</b>");
    const text = `\uFEFF${serializeDeck(deck)}`;
    const file = join(dir, "bom.slides.json");
    await writeFile(file, text, "utf8");
    const rawBefore = await readFile(file);
    assert.deepEqual([...rawBefore.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

    const parsed = parseDeck(text);
    assert.equal(parsed.deck.slides.length, 1);
    const first = parsed.deck.slides[0]?.elements[0];
    assert.ok(first?.kind === "text" && first.html.includes("首页文本"));

    const loaded = await loadDeck(file);
    assert.equal(loaded.slides.length, 1);
    const loadedFirst = loaded.slides[0]?.elements[0];
    assert.ok(loadedFirst?.kind === "text" && loadedFirst.html.includes("首页文本"));
    assert.deepEqual(await readFile(file), rawBefore, "读取不改原文（BOM 仍在盘上）");
  });

  it("P0-5 合法图片：PPTX 带一张媒体、HTML 带 data URI，正常行为不回归", async () => {
    const deckDir = await mkdtemp(join(dir, "ok-"));
    await mkdir(join(deckDir, "ok.assets"));
    await writeFile(join(deckDir, "ok.assets", "a.png"), PNG);
    const deck = deckWith(["ok.assets/a.png"]);
    const assets = await loadAssets(deck, deckDir);
    assert.equal(assets.size, 1);
    assert.equal(assets.get("ok.assets/a.png")?.info?.format, "png");

    const zip = await zipOf(assets);
    assert.equal((await mediaNames(zip)).length, 1);
    assert.match(await (zip.file("ppt/slides/slide1.xml") as JSZip.JSZipObject).async("string"), /<p:pic>/);

    const html = renderDeckDocument(
      deck,
      {
        deck,
        imageUrl: (src) => {
          const asset = assets.get(src);
          return asset === undefined ? null : `data:image/png;base64,${Buffer.from(asset.bytes).toString("base64")}`;
        },
      },
      "web",
    );
    assert.match(html, /data:image\/png;base64,/);
  });
});
