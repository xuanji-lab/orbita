import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { convertMarpFile, writeNewDeckExclusive } from "./marp-convert.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const MD = `---
marp: true
---
# 第一页

![图](pic.png)

---

# 第二页
`;

interface SavedDeck {
  slides: { elements: { kind: string; src?: string }[] }[];
}

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-marp-convert-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function newDir(name: string): Promise<string> {
  return mkdtemp(join(dir, `${name}-`));
}

async function readDeck(path: string): Promise<SavedDeck> {
  return JSON.parse(await readFile(path, "utf8")) as SavedDeck;
}

function imageSources(deck: SavedDeck): string[] {
  return deck.slides.flatMap((slide) => slide.elements.filter((element) => element.kind === "image").map((element) => element.src ?? ""));
}

async function assertAssetsExist(deckDir: string, deckPath: string): Promise<void> {
  const deck = await readDeck(deckPath);
  for (const src of imageSources(deck)) {
    const info = await stat(join(deckDir, src));
    assert.ok(info.isFile(), `${basename(deckPath)} 引用缺失：${src}`);
  }
}

function assertNoTemp(files: readonly string[]): void {
  const leftovers = files.filter((name) => name.endsWith(".tmp") || name.startsWith(".marp-stage-"));
  assert.deepEqual(leftovers, [], `残留临时文件 / staging：${leftovers.join(", ")}`);
}

async function setup(name: string): Promise<{ d: string; source: string }> {
  const d = await newDir(name);
  await writeFile(join(d, "pic.png"), PNG);
  const source = join(d, "deck.md");
  await writeFile(source, MD);
  return { d, source };
}

describe("Marp 转换落盘", () => {
  it("正常转换：新 deck 含两页与图片资源，目录不残留临时文件", async () => {
    const { d, source } = await setup("ok");
    const result = await convertMarpFile(source, [d]);
    assert.equal(basename(result.path), "deck.slides.json");
    assert.equal(result.pages, 2);
    const saved = await readDeck(result.path);
    assert.equal(saved.slides.length, 2);
    assert.ok(saved.slides[0]?.elements.some((e) => e.kind === "image" && e.src === "deck.assets/pic.png"));
    await assertAssetsExist(d, result.path);
    assertNoTemp(await readdir(d));
  });

  it("已有同名目标不覆盖：写到下一个序号，旧文件逐字保留", async () => {
    const { d, source } = await setup("existing");
    const old = join(d, "deck.slides.json");
    await writeFile(old, "OLD CONTENT");
    const result = await convertMarpFile(source, [d]);
    assert.equal(basename(result.path), "deck 2.slides.json");
    assert.equal(await readFile(old, "utf8"), "OLD CONTENT");
    assert.equal((await readDeck(result.path)).slides.length, 2);
    await assertAssetsExist(d, result.path);
  });

  it("转换中途失败：不留下 0 字节 / 半截文件，也不碰已有目标", async () => {
    const { d, source } = await setup("fail");
    const old = join(d, "deck.slides.json");
    await writeFile(old, "OLD CONTENT");
    await assert.rejects(
      () =>
        convertMarpFile(source, [d], {
          writeDeck: async () => {
            throw new Error("disk full");
          },
        }),
      /disk full/,
    );
    assert.equal(await readFile(old, "utf8"), "OLD CONTENT");
    const files = await readdir(d);
    assert.ok(!files.includes("deck 2.slides.json"), "失败后不会留下 0 字节目标");
    assert.ok(!files.includes("deck 2.assets"), "失败后不残留为这次转换新建的 assets 目录");
    assertNoTemp(files);
  });

  it("确定性 EEXIST：成功方先发布后，失败方绝不删共享 assets", async () => {
    const { d, source } = await setup("eexist");
    let first = true;
    const result = await convertMarpFile(source, [d], {
      writeDeck: async (target, bytes) => {
        if (!first) {
          await writeNewDeckExclusive(target, bytes);
          return;
        }
        first = false;
        // 模拟并发成功方：先把同一目标与同一 assets 发布出去，再让本次发布看到 EEXIST
        await writeFile(target, bytes);
        const cause = new Error("EEXIST simulated") as NodeJS.ErrnoException;
        cause.code = "EEXIST";
        throw cause;
      },
    });
    assert.equal(basename(result.path), "deck 2.slides.json");
    const winner = join(d, "deck.slides.json");
    await assertAssetsExist(d, winner);
    await assertAssetsExist(d, result.path);
    assert.equal(await readFile(join(d, "deck.assets/pic.png")).then((b) => b.equals(PNG)), true);
    assertNoTemp(await readdir(d));
  });

  it("4 并发 × 6 轮：命名不退化，所有成功 deck 的引用都存在，失败方不删别人的 assets", async () => {
    for (let round = 0; round < 6; round += 1) {
      const { d, source } = await setup(`race-${round}`);
      const results = await Promise.all(Array.from({ length: 4 }, () => convertMarpFile(source, [d])));
      assert.deepEqual(
        results.map((result) => basename(result.path)).sort(),
        ["deck 2.slides.json", "deck 3.slides.json", "deck 4.slides.json", "deck.slides.json"],
        `第 ${round + 1} 轮命名`,
      );
      assert.equal(new Set(results.map((result) => result.path)).size, 4);
      for (const result of results) await assertAssetsExist(d, result.path);
      assertNoTemp(await readdir(d));
    }
  });

  it("独占发布失败（目标已被占用）：临时文件被清理，旧目标不动", async () => {
    const d = await newDir("publish");
    const target = join(d, "taken.slides.json");
    await writeFile(target, "OLD CONTENT");
    await assert.rejects(
      () => writeNewDeckExclusive(target, Buffer.from('{"slides":[]}')),
      (cause: unknown) => (cause as NodeJS.ErrnoException).code === "EEXIST",
    );
    assert.equal(await readFile(target, "utf8"), "OLD CONTENT");
    const files = await readdir(d);
    assert.deepEqual(files, ["taken.slides.json"]);
  });
});
