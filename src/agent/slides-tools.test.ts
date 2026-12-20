import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { RequestBroker } from "./request-broker.ts";
import { createSlidesTools } from "./slides-tools.ts";
import { parseDeck } from "../shared/slides.ts";
import { LAYOUT_GUIDE } from "../shared/slides-layouts.ts";
import { readCommandCard, readOpenPanel } from "../shared/builtin-command.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let dir: string;
let outside: string;
const sent: Record<string, unknown>[] = [];
let tools: Record<string, ToolDefinition>;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-slides-tools-"));
  outside = await mkdtemp(join(tmpdir(), "orbita-slides-tools-out-"));
  const broker = new RequestBroker((event) => {
    sent.push(event as Record<string, unknown>);
    const requestId = (event as { requestId: string }).requestId;
    queueMicrotask(() => broker.resolve(requestId, { ok: true, path: join(dir, "x.pdf"), bytes: 2048, pages: 3 }));
  });
  const list = createSlidesTools(broker, "s1", { cwd: dir, writeRoots: [dir], workspaceId: "w1", attachedImages: () => [join(dir, "hawker.png")] });
  tools = Object.fromEntries(list.map((tool) => [tool.name, tool]));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

/**
 * 在 linkPath 造一个指向 target 目录的链接。
 * Windows 无符号链接权限时 symlink 会 EPERM；junction 不需要特权（只能指目录，用例里再取目录内的文件）。
 * POSIX 仍用真 symlink。
 */
async function linkDir(target: string, linkPath: string): Promise<void> {
  if (process.platform === "win32") await symlink(target, linkPath, "junction");
  else await symlink(target, linkPath);
}

async function run(name: string, params: Record<string, unknown>) {
  const tool = tools[name] as ToolDefinition;
  const result = await tool.execute("t1", params as never, undefined, undefined, undefined as never);
  const first = result.content[0];
  return { text: first !== undefined && first.type === "text" ? first.text : "", details: result.details as unknown };
}

describe("slides tools", () => {
  it("六个工具齐全；描述只留一两句 + 指路 slides 技能（细则在内置插件里，不再每轮发给模型）", () => {
    assert.deepEqual(Object.keys(tools).sort(), ["slides_create", "slides_edit", "slides_export", "slides_insert_image", "slides_read", "slides_write"]);
    for (const name of ["slides_create", "slides_write"]) assert.match(tools[name]?.description ?? "", /read the `slides` skill/, `${name} 的描述要指路 slides 技能`);
    for (const name of ["slides_edit", "slides_export"]) assert.match(tools[name]?.description ?? "", /`slides` skill/, `${name} 的描述要指路 slides 技能`);
    // 瘦身守门：描述合计 ≤2500 字符（此前 11.8k，单 slides_write 5.4k）；谁往描述里塞回版式清单，这里先红
    const total = Object.values(tools).reduce((sum, tool) => sum + tool.description.length, 0);
    assert.equal(total <= 1800, true, `slides 六个工具的描述合计 ${total} 字符，超了——细则写进 slides 技能，不写进描述`);
    for (const tool of Object.values(tools)) assert.doesNotMatch(tool.description, /DESIGN RULES|1280×720/);
  });

  it("create：落盘 0 页、details 带 openPanel(force) 与 card", async () => {
    const out = await run("slides_create", { title: "花园城市新加坡", aspect: "16:9" });
    const path = join(dir, "花园城市新加坡.slides.json");
    assert.deepEqual(parseDeck(await readFile(path, "utf8")).deck.slides, []);
    assert.deepEqual(readOpenPanel(out.details), { kind: "slides", path, force: true });
    assert.equal(readCommandCard(out.details)?.title, "花园城市新加坡");
    // 重名加序号
    await run("slides_create", { title: "花园城市新加坡" });
    assert.ok((await readdir(dir)).includes("花园城市新加坡 2.slides.json"));
  });

  it("create 拒绝工作区外与非 .slides.json", async () => {
    await assert.rejects(() => run("slides_create", { title: "x", path: join(outside, "a.slides.json") }), /inside the workspace/);
    await assert.rejects(() => run("slides_create", { title: "x", path: "a.json" }), /\.slides\.json/);
    await assert.rejects(() => run("slides_create", { title: "x", path: "../escape.slides.json" }), /inside the workspace/);
  });

  it("write：五页一次写入，页数对，非 force 的 openPanel", async () => {
    const path = "花园城市新加坡.slides.json";
    const out = await run("slides_write", {
      path,
      slides: [1, 2, 3, 4, 5].map((n) => ({ at: n, elements: [{ kind: "text", html: `第${n}页`, x: 80, y: 80, w: 600, h: 80 }], notes: `备注${n}` })),
    });
    assert.match(out.text, /now has 5 slide/);
    assert.equal(readOpenPanel(out.details)?.force, undefined);
    const deck = parseDeck(await readFile(join(dir, path), "utf8")).deck;
    assert.equal(deck.slides.length, 5);
    assert.equal(deck.slides[2]?.notes, "备注3");
  });

  it("write：坏元素报错带位置，文件不变", async () => {
    const path = join(dir, "花园城市新加坡.slides.json");
    const before = await readFile(path, "utf8");
    await assert.rejects(() => run("slides_write", { path, slides: [{ at: 1, elements: [{ kind: "image", src: "../../x.png" }] }] }), /slides\[0\]\.elements\[0\]/);
    assert.equal(await readFile(path, "utf8"), before);
  });

  it("write：箭头与表格写入后 read 读得回", async () => {
    const path = "花园城市新加坡.slides.json";
    await run("slides_write", {
      path,
      slides: [
        { at: 2, elements: [{ kind: "line", x: 100, y: 300, w: 400, h: 1, points: [[0, 0], [400, 0]], endArrow: "arrow" }] },
        { at: 4, elements: [{ kind: "table", rows: [["a", "b", "c"], ["1", "2", "3"], ["4", "5", "6"]], x: 100, y: 100, w: 600, h: 300 }] },
      ],
    });
    const read = await run("slides_read", { path });
    assert.match(read.text, /endArrow=arrow/);
    assert.match(read.text, /table id=\S+ .* 3×3/);
    const one = await run("slides_read", { path, slide: 2 });
    assert.ok(!one.text.includes("Slide 1"));
  });

  it("edit：改标题、加页后 move，id 不存在给人话", async () => {
    const path = "花园城市新加坡.slides.json";
    const deck = parseDeck(await readFile(join(dir, path), "utf8")).deck;
    const id = deck.slides[0]?.elements[0]?.id as string;
    await run("slides_edit", { path, ops: [{ op: "patch", slide: 1, id, patch: { html: "城市长在花园里" } }] });
    assert.match((await run("slides_read", { path, slide: 1 })).text, /城市长在花园里/);
    await assert.rejects(() => run("slides_edit", { path, ops: [{ op: "delete", slide: 1, id: "nope" }] }), /没有元素 nope/);
    await assert.rejects(() => run("slides_edit", { path, ops: [{ op: "frobnicate" }] }), /unknown op/);
    await run("slides_write", { path, slides: [{ elements: [{ kind: "text", html: "结语" }] }] });
    assert.match((await run("slides_read", { path })).text, /6 slide/);
  });

  it("insert_image：复制进 assets、加元素；非图片 / 找不到 / 页号越界报错", async () => {
    const path = "花园城市新加坡.slides.json";
    await writeFile(join(dir, "hawker.png"), PNG);
    const out = await run("slides_insert_image", { path, slide: 3, image_path: "hawker.png" });
    assert.match(out.text, /花园城市新加坡\.assets\/hawker\.png/);
    assert.ok((await readdir(join(dir, "花园城市新加坡.assets"))).includes("hawker.png"));
    const deck = parseDeck(await readFile(join(dir, path), "utf8")).deck;
    const img = deck.slides[2]?.elements.find((e) => e.kind === "image");
    assert.equal(img?.kind === "image" && img.src, "花园城市新加坡.assets/hawker.png");
    await writeFile(join(dir, "fake.png"), "not an image, just text, long enough to pass");
    await assert.rejects(() => run("slides_insert_image", { path, slide: 3, image_path: "fake.png" }), /Not a supported image/);
    await assert.rejects(() => run("slides_insert_image", { path, slide: 3, image_path: "nope.png" }), /not found/);
    await assert.rejects(() => run("slides_insert_image", { path, slide: 99, image_path: "hawker.png" }), /没有第 99 页/);
  });

  it("insert_image：attached 取用户附在对话里的图；没附图给出指引", async () => {
    const path = "花园城市新加坡.slides.json";
    const out = await run("slides_insert_image", { path, slide: 4, image_path: "attached" });
    assert.match(out.text, /Inserted .*hawker\.png/);
    await assert.rejects(() => run("slides_insert_image", { path, slide: 4, image_path: "attached:3" }), /Only 1 attached image/);
  });

  it("图片来源闸：../ 越界、工作区外绝对路径、链接（Windows junction / POSIX symlink）指到外面都拒（insert_image 与 write 的图片槽位同一道闸）", async () => {
    const path = "花园城市新加坡.slides.json";
    const secret = join(outside, "secret.png");
    await writeFile(secret, PNG);
    // ../ 越界：outside 与 dir 同在 tmpdir 下，是 dir 的兄弟；relative 按平台分隔符构造
    const parentRelative = relative(dir, secret);
    assert.ok(parentRelative.startsWith(`..${sep}`) && !isAbsolute(parentRelative), `应构造出工作区外的相对路径：${parentRelative}`);
    await assert.rejects(() => run("slides_insert_image", { path, slide: 3, image_path: parentRelative }), /outside the workspace/);
    await assert.rejects(() => run("slides_insert_image", { path, slide: 3, image_path: secret }), /outside the workspace/);
    const linkDirPath = join(dir, "outside-link");
    await linkDir(outside, linkDirPath);
    try {
      const linkedImage = join("outside-link", "secret.png");
      await assert.rejects(() => run("slides_insert_image", { path, slide: 3, image_path: linkedImage }), /outside the workspace/);
      await assert.rejects(
        () => run("slides_write", { path, slides: [{ layout: "image-right", slots: { title: "x", bullets: ["a"], image: secret } }] }),
        /outside the workspace/,
      );
      await assert.rejects(
        () => run("slides_write", { path, slides: [{ layout: "image-right", slots: { title: "x", bullets: ["a"], image: linkedImage } }] }),
        /outside the workspace/,
      );
    } finally {
      await rm(linkDirPath, { recursive: true, force: true });
    }
    // 越界的图没有被拷进 assets
    assert.equal((await readdir(join(dir, "花园城市新加坡.assets"))).includes("secret.png"), false);
    // 根外且不存在：仍报找不到（不泄露「外面有没有这个文件」之外的信息，也不当成越界）
    await assert.rejects(() => run("slides_insert_image", { path, slide: 3, image_path: join(outside, "none.png") }), /not found/);
  });

  it("图片来源闸：工作区、附加目录、额外读根（工作台 / 附件副本）里的图照常放行", async () => {
    const path = "花园城市新加坡.slides.json";
    const attachedDir = await mkdtemp(join(tmpdir(), "orbita-slides-tools-att-"));
    const extra = await mkdtemp(join(tmpdir(), "orbita-slides-tools-extra-"));
    try {
      await writeFile(join(attachedDir, "in-attached.png"), PNG);
      await mkdir(join(dir, "素材"), { recursive: true });
      await writeFile(join(dir, "素材", "in-ws.png"), PNG);
      await writeFile(join(extra, "wb.png"), PNG);
      const broker = new RequestBroker(() => undefined);
      const wide = Object.fromEntries(
        createSlidesTools(broker, "s2", { cwd: dir, writeRoots: [dir, attachedDir], imageReadRoots: [extra], workspaceId: "w1" }).map((tool) => [tool.name, tool]),
      );
      const call = async (image: string): Promise<string> => {
        const result = await (wide["slides_insert_image"] as ToolDefinition).execute("t", { path, slide: 3, image_path: image } as never, undefined, undefined, undefined as never);
        const first = result.content[0];
        return first !== undefined && first.type === "text" ? first.text : "";
      };
      assert.match(await call("素材/in-ws.png"), /Inserted/);
      assert.match(await call(join(dir, "素材", "in-ws.png")), /Inserted/);
      assert.match(await call(join(attachedDir, "in-attached.png")), /Inserted/);
      assert.match(await call(join(extra, "wb.png")), /Inserted/);
      // 额外读根不是写根：窄实例（没给 extra）拒绝同一张图
      await assert.rejects(() => run("slides_insert_image", { path, slide: 3, image_path: join(extra, "wb.png") }), /outside the workspace/);
    } finally {
      await rm(attachedDir, { recursive: true, force: true });
      await rm(extra, { recursive: true, force: true });
    }
  });

  it("write 引用不存在的图 → 体检里提醒", async () => {
    const out = await run("slides_write", { path: "花园城市新加坡.slides.json", slides: [{ at: 1, elements: [{ kind: "image", src: "x.assets/none.png" }] }] });
    assert.match(out.text, /does not exist/);
  });

  it("主题与版式：create 选主题；write 用 layout + slots（含 attached 图），描述教设计，超限出 warning 不报错", async () => {
    // 兜底：create 的结果带版式名与技能指路 + 所选主题的说明，没读技能的模型至少看得到版式名
    const created = await run("slides_create", { title: "主题测试", theme: "forest" });
    assert.match(created.text, /Layouts: cover, section, bullets, two-column, image-left, image-right, image-full, table, quote, stat, closing — full rules/);
    assert.match(created.text, /`slides` skill/);
    assert.match(created.text, /theme forest — deep green with orange/);
    const path = join(dir, "主题测试.slides.json");
    assert.equal(parseDeck(await readFile(path, "utf8")).deck.theme?.id, "forest");
    await writeFile(join(dir, "hawker.png"), PNG);
    const out = await run("slides_write", {
      path,
      slides: [
        { layout: "cover", slots: { title: "新加坡简介", subtitle: "一座花园城市" } },
        { layout: "bullets", slots: { title: "这是一个非常非常非常长的标题，远远超过十六个字", bullets: ["a", "b", "c", "d", "e", "f", "g"] } },
        { layout: "image-right", slots: { title: "小贩中心", bullets: ["平价", "多元"], image: "attached" } },
      ],
    });
    assert.match(out.text, /Warnings/);
    assert.match(out.text, /7 bullets/);
    const deck = parseDeck(await readFile(path, "utf8")).deck;
    assert.equal(deck.slides.length, 3);
    assert.deepEqual(deck.slides.map((s) => s.layout), ["cover", "bullets", "image-right"]);
    const pic = deck.slides[2]!.elements.find((e) => e.kind === "image");
    assert.ok(pic !== undefined && pic.kind === "image" && /主题测试\.assets\//.test(pic.src));
    // 换主题：整份跟着变
    await run("slides_edit", { path, ops: [{ op: "set_deck", theme: "mono" }] });
    const after = parseDeck(await readFile(path, "utf8")).deck;
    assert.equal(after.theme?.id, "mono");
    assert.equal(after.slides[1]!.background, "#ffffff");
    await assert.rejects(() => run("slides_write", { path, slides: [{ layout: "poster", slots: {} }] }), /unknown layout/);
    // 版式用错（two-column 缺 columns）：错误里带上这个版式的说明，模型不必再去翻技能
    await assert.rejects(
      () => run("slides_write", { path, slides: [{ layout: "two-column", slots: { title: "对比" } }] }),
      (cause: unknown) => cause instanceof Error && /needs slots\.columns/.test(cause.message) && cause.message.includes(`Layout reference:\n- ${LAYOUT_GUIDE["two-column"]}`),
    );
  });

  it("export：走 broker，带 workspaceId，返回卡片", async () => {
    sent.length = 0;
    const out = await run("slides_export", { path: "花园城市新加坡.slides.json", format: "pdf" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.["type"], "slidesRequest");
    assert.equal(sent[0]?.["workspaceId"], "w1");
    assert.match(out.text, /Exported pdf/);
    assert.equal(readCommandCard(out.details)?.kind, "export");
    await assert.rejects(() => run("slides_export", { path: "花园城市新加坡.slides.json", format: "docx" }), /format/);
  });

  it("不存在的演示文稿给出指向 slides_create 的提示", async () => {
    await assert.rejects(() => run("slides_read", { path: "nope.slides.json" }), /slides_create/);
  });
});
