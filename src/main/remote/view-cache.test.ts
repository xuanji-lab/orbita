/**
 * 远程会话本机缓存（view-cache.ts）的单测：存取、坏的 / 版本不认识的删掉、键不相撞、淘汰、按互联电脑 / 工作区删、
 * 「不在了」删、去抖期间进程没了。临时目录，不碰真的用户数据目录。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteReadResult, RemoteRecord } from "../../shared/remote-sessions.ts";
import { recordFromMirrorLine } from "./mirror-read.ts";
import { recordsFromClaudeCodeLines } from "./transcript.ts";
import { ViewCache, type ViewCacheKey } from "./view-cache.ts";

type Ok = Extract<RemoteReadResult, { ok: true }>;

const KEY: ViewCacheKey = { hostId: "cloud-1", dir: "/srv/game", sessionId: "11111111-1111-4111-8111-111111111111", linkId: null };

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-view-cache-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function user(id: string, text: string): RemoteRecord {
  return { id, role: "user", content: [{ type: "text", text }], timestamp: 1000 };
}

function ok(records: RemoteRecord[], reset: boolean, extra: Partial<Ok> = {}): Ok {
  return { ok: true, records, authors: [], reset, cursor: "g1:100", turn: null, turnFailure: null, ...extra };
}

function texts(result: Ok | null): string[] {
  return (result?.records ?? []).map((record) => (record.role === "user" && record.content[0]?.type === "text" ? record.content[0].text : record.id));
}

async function jsonFiles(): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
}

describe("存与取", () => {
  test("reset 整份 + 增量按 id 覆盖 / 追加（与界面同一套并法）；读出来是一推带 cached 的 reset，确认时刻是最后一次成功", async () => {
    let now = 5000;
    const cache = new ViewCache({ dir, debounceMs: 10, now: () => now });
    cache.observe(KEY, ok([user("a", "一"), user("b", "二")], true, { authors: [{ recordId: "a", author: { id: "p1", name: "Alex Lin" } }] }));
    now = 6000;
    cache.observe(KEY, ok([user("b", "二改"), user("c", "三")], false));
    await cache.flush();
    const loaded = await new ViewCache({ dir }).load(KEY);
    assert.ok(loaded !== null);
    assert.deepEqual(texts(loaded), ["一", "二改", "三"]);
    assert.deepEqual(loaded.authors, [{ recordId: "a", author: { id: "p1", name: "Alex Lin" } }]);
    assert.equal(loaded.reset, true);
    assert.deepEqual(loaded.cached, { confirmedAt: 6000 });
    assert.equal(loaded.cursor, "");
  });

  test("新的 reset 整份换掉（回退 / 换代 / 截短后不留旧的行）", async () => {
    const cache = new ViewCache({ dir, debounceMs: 10 });
    cache.observe(KEY, ok([user("a", "旧一"), user("b", "旧二"), user("c", "旧三")], true));
    cache.observe(KEY, ok([user("x", "新一")], true));
    await cache.flush();
    assert.deepEqual(texts(await cache.load(KEY)), ["新一"]);
  });

  test("不收的：先显示缓存那一推、没有底的增量、非 missing 的失败", async () => {
    const cache = new ViewCache({ dir, debounceMs: 10 });
    cache.observe(KEY, ok([user("a", "增量")], false));
    cache.observe(KEY, ok([user("a", "缓存")], true, { cached: { confirmedAt: 1 } }));
    await cache.flush();
    assert.deepEqual(await jsonFiles(), []);
    cache.observe(KEY, ok([user("a", "真的")], true));
    await cache.flush();
    cache.observe(KEY, { ok: false, failure: "offline", detail: "ssh: connect to host example.com port 22: Connection refused" });
    cache.observe(KEY, { ok: false, failure: "unreadable", detail: "x" });
    await cache.flush();
    assert.deepEqual(texts(await cache.load(KEY)), ["真的"]);
  });

  test("图片：数据换成「没有同步」的占位；占位照旧；文件里没有图片数据", async () => {
    const cache = new ViewCache({ dir, debounceMs: 10 });
    const DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB-image-bytes";
    const record = {
      id: "img",
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image", data: DATA, mimeType: "image/png" },
        { type: "image", data: "", mimeType: "image/jpeg", omitted: "not-synced" },
      ],
      timestamp: 1,
    } as unknown as RemoteRecord;
    const placeholder = { id: "big", role: "user", content: [], timestamp: 2, omitted: "too-large", omittedBytes: 9_000_000 } as unknown as RemoteRecord;
    cache.observe(KEY, ok([record, placeholder], true));
    await cache.flush();
    const [file] = await jsonFiles();
    assert.ok(file !== undefined);
    assert.ok(!(await readFile(join(dir, file), "utf8")).includes(DATA));
    const loaded = await cache.load(KEY);
    assert.deepEqual(loaded?.records[0], {
      id: "img",
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image", data: "", mimeType: "image/png", omitted: "not-synced" },
        { type: "image", data: "", mimeType: "image/jpeg", omitted: "not-synced" },
      ],
      timestamp: 1,
    });
    assert.deepEqual(loaded?.records[1], placeholder);
  });

  test("读别的会话的工具结果（omitted: \"other-session\"）：存取后照样是占位——标记在，内容 / 入参空，没有 details；盘上被塞了内容也一样", async () => {
    const SECRET = "别的会话的原话-5e1d";
    const line = (extra: Record<string, unknown>): string =>
      JSON.stringify({ id: "t1", role: "tool", toolCallId: "c1", toolName: "read_task", input: {}, content: [], timestamp: 5, status: "complete", isError: false, omitted: "other-session", ...extra });
    const live = recordFromMirrorLine(line({}));
    assert.ok(live !== null);
    const cache = new ViewCache({ dir, debounceMs: 10 });
    cache.observe(KEY, ok([user("u1", "读一下那条任务"), live], true));
    await cache.flush();
    const loaded = await new ViewCache({ dir }).load(KEY);
    assert.ok(loaded !== null, "带 other-session 标记的记录过得了校验");
    const tool = loaded.records[1];
    assert.deepEqual(tool, live, "与读副本时得到的那一条（界面据 omitted 画占位）完全一样");
    assert.equal(Reflect.get(tool ?? {}, "omitted"), "other-session");
    assert.deepEqual(Reflect.get(tool ?? {}, "content"), []);
    assert.deepEqual(Reflect.get(tool ?? {}, "input"), {});
    assert.equal("details" in (tool ?? {}), false);
    // 盘上那份被改过、塞进了内容 / 入参 / details：读回来照样清空
    const [file] = await jsonFiles();
    assert.ok(file !== undefined);
    const path = join(dir, file);
    const raw = JSON.parse(await readFile(path, "utf8")) as { records: Record<string, unknown>[] };
    raw.records[1] = JSON.parse(line({ input: { task: SECRET }, content: [{ type: "text", text: SECRET }], details: { readTask: { title: SECRET } } })) as Record<string, unknown>;
    await writeFile(path, JSON.stringify(raw));
    const reloaded = await new ViewCache({ dir }).load(KEY);
    assert.ok(reloaded !== null);
    assert.ok(!JSON.stringify(reloaded.records).includes(SECRET));
    assert.deepEqual(reloaded.records[1], live);
  });

  test("Claude Code 会话翻出来的记录（文本 / 思考 / 工具调用 / 工具结果 / 图片）原样存取（图片数据除外）", async () => {
    const row = (n: number, body: Record<string, unknown>): string =>
      JSON.stringify({ uuid: `r${String(n)}`, parentUuid: n === 1 ? null : `r${String(n - 1)}`, timestamp: new Date(1_800_000_000_000 + n * 1000).toISOString(), cwd: "/srv/game", ...body });
    const lines = [
      row(1, { type: "user", message: { role: "user", content: [{ type: "text", text: "读一下" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }] } }),
      row(2, {
        type: "assistant",
        message: {
          id: "m1",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [
            { type: "thinking", thinking: "想一想", signature: "s" },
            { type: "text", text: "好" },
            { type: "tool_use", id: "tu1", name: "Read", input: { file_path: "/srv/game/a.txt" } },
          ],
        },
      }),
      row(3, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "文件内容" }] } }),
      row(4, { type: "assistant", message: { id: "m2", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "读完了" }] } }),
    ];
    const records = recordsFromClaudeCodeLines(lines).records;
    assert.ok(records.length >= 4, JSON.stringify(records));
    const cache = new ViewCache({ dir, debounceMs: 10 });
    cache.observe(KEY, ok(records, true));
    await cache.flush();
    const loaded = await cache.load(KEY);
    assert.ok(loaded !== null, "Claude Code 的记录过不了校验：缓存对 Claude Code 会话就没用了");
    const strip = (list: readonly RemoteRecord[]): unknown =>
      JSON.parse(JSON.stringify(list, (key, value: unknown) => (key === "data" && typeof value === "string" ? "" : value)));
    const normalized = (list: readonly RemoteRecord[]): unknown =>
      JSON.parse(JSON.stringify(strip(list)).replaceAll('"mimeType":"image/png"}', '"mimeType":"image/png","omitted":"not-synced"}'));
    assert.deepEqual(loaded.records, normalized(records));
  });
});

describe("坏的、旧的、对不上的：删掉、当没有", () => {
  async function writtenFile(): Promise<string> {
    const cache = new ViewCache({ dir, debounceMs: 10 });
    cache.observe(KEY, ok([user("a", "一")], true));
    await cache.flush();
    const [file] = await jsonFiles();
    assert.ok(file !== undefined);
    return join(dir, file);
  }

  for (const [name, mangle] of [
    ["JSON 写坏了（半截）", (text: string) => text.slice(0, text.length / 2)],
    ["版本不认识", (text: string) => text.replace('"v":1', '"v":2')],
    ["记录过不了校验", (text: string) => text.replace('"role":"user"', '"role":"intent-recall"')],
    ["确认时刻不是数", (text: string) => text.replace(/"confirmedAt":\d+/, '"confirmedAt":"x"')],
    ["确认时刻是 0", (text: string) => text.replace(/"confirmedAt":\d+/, '"confirmedAt":0')],
    ["确认时刻是负数", (text: string) => text.replace(/"confirmedAt":\d+/, '"confirmedAt":-5000')],
    ["署名形状不对", (text: string) => text.replace('"authors":[]', '"authors":[{"recordId":1}]')],
  ] as const) {
    test(name, async () => {
      const path = await writtenFile();
      await writeFile(path, mangle(await readFile(path, "utf8")));
      assert.equal(await new ViewCache({ dir }).load(KEY), null);
      await assert.rejects(stat(path), "坏的那份删掉了");
    });
  }

  test("确认时刻在将来（时钟往回拨过 / 9e15）：照样画，确认时刻按「现在」算", async () => {
    const path = await writtenFile();
    const now = Date.now();
    for (const future of [now + 3_600_000, 9e15]) {
      await writeFile(path, (await readFile(path, "utf8")).replace(/"confirmedAt":[0-9e+.]+/, `"confirmedAt":${String(future)}`));
      const loaded = await new ViewCache({ dir, now: () => now }).load(KEY);
      assert.deepEqual(texts(loaded), ["一"]);
      assert.deepEqual(loaded?.cached, { confirmedAt: now });
    }
  });

  test("文件里的键与要读的对不上（摘要撞了 / 被挪了名）：不读、删掉", async () => {
    const path = await writtenFile();
    const other: ViewCacheKey = { ...KEY, sessionId: "22222222-2222-4222-8222-222222222222" };
    const writer = new ViewCache({ dir, debounceMs: 10 });
    writer.observe(other, ok([user("z", "别的会话")], true));
    await writer.flush();
    const otherPath = (await jsonFiles()).map((name) => join(dir, name)).find((candidate) => candidate !== path);
    assert.ok(otherPath !== undefined);
    // 把另一条的内容放到这条的文件名上
    await writeFile(path, await readFile(otherPath, "utf8"));
    assert.equal(await new ViewCache({ dir }).load(KEY), null);
    await assert.rejects(stat(path));
  });

  test("键：两台互联电脑、两个工作区、同一会话 id 的镜像与非镜像，各是各的", async () => {
    const keys: ViewCacheKey[] = [
      KEY,
      { ...KEY, hostId: "cloud-2" },
      { ...KEY, dir: "/srv/other" },
      { ...KEY, linkId: "lk-0123456789abcdef" },
      { ...KEY, linkId: "lk-fedcba9876543210" },
      // 拼接会撞的：目录与会话 id 的边界挪一下
      { ...KEY, dir: "/srv/game\u0000", sessionId: KEY.sessionId.slice(1) },
    ];
    const cache = new ViewCache({ dir, debounceMs: 10 });
    keys.forEach((key, i) => cache.observe(key, ok([user("a", `第 ${String(i)} 条`)], true)));
    await cache.flush();
    assert.equal((await jsonFiles()).length, keys.length);
    const reader = new ViewCache({ dir });
    for (const [i, key] of keys.entries()) assert.deepEqual(texts(await reader.load(key)), [`第 ${String(i)} 条`]);
  });
});

describe("删", () => {
  test("「不在了」（missing）：这一条删掉，在等的写也不再落盘", async () => {
    const cache = new ViewCache({ dir, debounceMs: 10 });
    cache.observe(KEY, ok([user("a", "一")], true));
    await cache.flush();
    cache.observe(KEY, ok([user("b", "二")], false));
    cache.observe(KEY, { ok: false, failure: "missing", detail: "gone" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await cache.flush();
    assert.deepEqual(await jsonFiles(), []);
    assert.equal(await cache.load(KEY), null);
  });

  test("移除一台互联电脑 / 一个工作区：只删它下面的", async () => {
    const keys = {
      a: KEY,
      b: { ...KEY, sessionId: "22222222-2222-4222-8222-222222222222" },
      c: { ...KEY, dir: "/srv/other" },
      d: { ...KEY, hostId: "cloud-2" },
    };
    const cache = new ViewCache({ dir, debounceMs: 10 });
    for (const key of Object.values(keys)) cache.observe(key, ok([user("a", key.dir)], true));
    await cache.flush();
    await cache.removeWorkspace("cloud-1", "/srv/game");
    assert.equal(await cache.load(keys.a), null);
    assert.equal(await cache.load(keys.b), null);
    assert.ok((await cache.load(keys.c)) !== null);
    assert.ok((await cache.load(keys.d)) !== null);
    await cache.removeHost("cloud-1");
    assert.equal(await cache.load(keys.c), null);
    assert.ok((await cache.load(keys.d)) !== null);
  });

  test("移除时还在内存里没落盘的：不会在删之后又写回来", async () => {
    const cache = new ViewCache({ dir, debounceMs: 30 });
    cache.observe(KEY, ok([user("a", "一")], true));
    await cache.removeHost("cloud-1");
    await new Promise((resolve) => setTimeout(resolve, 100));
    cache.release(KEY);
    await cache.flush();
    assert.deepEqual(await jsonFiles(), []);
  });
});

describe("落盘", () => {
  test("去抖：一阵变化只写一次；热路径上不写", async () => {
    const cache = new ViewCache({ dir, debounceMs: 400 });
    cache.observe(KEY, ok([user("a", "一")], true));
    for (let i = 0; i < 5; i += 1) cache.observe(KEY, ok([user(`b${String(i)}`, String(i))], false));
    assert.deepEqual(await jsonFiles(), [], "observe 当场不写");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal((await jsonFiles()).length, 1);
    assert.equal(texts(await cache.load(KEY)).length, 6);
  });

  test("去抖期间进程没了：盘上是上一份完整的；没写过的那条没有（不是半份）", async () => {
    // 去抖调长：「进程没了」发生在去抖到点之前（flush 不管去抖，照写）
    const first = new ViewCache({ dir, debounceMs: 60_000 });
    first.observe(KEY, ok([user("a", "一")], true));
    await first.flush();
    first.observe(KEY, ok([user("b", "二")], false));
    const other: ViewCacheKey = { ...KEY, sessionId: "22222222-2222-4222-8222-222222222222" };
    first.observe(other, ok([user("z", "没来得及写")], true));
    // 「进程没了」：不 flush、不 release，换一个新的实例读同一个目录
    const after = new ViewCache({ dir });
    assert.deepEqual(texts(await after.load(KEY)), ["一"]);
    assert.equal(await after.load(other), null);
  });

  test("写到一半没了（只剩临时文件）：临时文件从不读；一分钟后的下一次写把它清掉", async () => {
    let now = Date.now();
    const cache = new ViewCache({ dir, debounceMs: 10, now: () => now });
    cache.observe(KEY, ok([user("a", "一")], true));
    await cache.flush();
    const [file] = await jsonFiles();
    assert.ok(file !== undefined);
    const tmp = join(dir, `${file}.deadbeef.tmp`);
    await writeFile(tmp, '{"v":1,"key":');
    assert.deepEqual(texts(await new ViewCache({ dir }).load(KEY)), ["一"]);
    now += 120_000;
    cache.observe(KEY, ok([user("b", "二")], false));
    await cache.flush();
    await assert.rejects(stat(tmp));
  });

  test("单条超过上限不缓存，已有的那份删掉（下次打开走「读取中」）", async () => {
    const cache = new ViewCache({ dir, debounceMs: 10, maxEntryBytes: 2000 });
    cache.observe(KEY, ok([user("a", "小")], true));
    await cache.flush();
    assert.equal((await jsonFiles()).length, 1);
    cache.observe(KEY, ok([user("b", "大".repeat(2000))], false));
    await cache.flush();
    assert.deepEqual(await jsonFiles(), []);
  });

  test("总量超了：按最近打开从最久的删起，刚写的不删；打开过的（load）算新", async () => {
    const cache = new ViewCache({ dir, debounceMs: 10, maxTotalBytes: 1000 });
    const keys = ["a", "b", "c"].map((s): ViewCacheKey => ({ ...KEY, sessionId: s }));
    const body = (s: string): RemoteRecord[] => [user(s, s.repeat(150))];
    for (const key of keys.slice(0, 2)) cache.observe(key, ok(body(key.sessionId), true));
    await cache.flush();
    const size = (await stat(join(dir, (await jsonFiles())[0] ?? ""))).size;
    assert.ok(size * 2 <= 1000 && size * 3 > 1000, `fixture size ${String(size)}`);
    // a 早、b 晚；然后打开 a（摸一下）→ b 成了最久没打开的
    const files = await jsonFiles();
    for (const name of files) await utimes(join(dir, name), new Date(1_000_000), new Date(1_000_000));
    assert.ok((await cache.load(keys[0] as ViewCacheKey)) !== null);
    cache.observe(keys[2] as ViewCacheKey, ok(body("c"), true));
    await cache.flush();
    assert.equal((await jsonFiles()).length, 2);
    const reader = new ViewCache({ dir });
    assert.ok((await reader.load(keys[0] as ViewCacheKey)) !== null, "刚打开过的留着");
    assert.equal(await reader.load(keys[1] as ViewCacheKey), null, "最久没打开的被淘汰");
    assert.ok((await reader.load(keys[2] as ViewCacheKey)) !== null, "刚写的留着");
  });

  test("没人看了（release）：只是确认时刻往后挪了也落盘", async () => {
    let now = 1000;
    const cache = new ViewCache({ dir, debounceMs: 10, now: () => now });
    cache.observe(KEY, ok([user("a", "一")], true));
    await cache.flush();
    now = 9000;
    cache.observe(KEY, ok([], false));
    cache.release(KEY);
    await cache.flush();
    assert.deepEqual((await new ViewCache({ dir }).load(KEY))?.cached, { confirmedAt: 9000 });
  });
});

describe("停下留着的半截回复（partial.stopped）不进缓存（2026-12-20）", () => {
  test("observe 收到带半截回复的一推（在写的、停下留着的）：只存记录；读回来没有 partial、也不冒充确认过的内容", async () => {
    const cache = new ViewCache({ dir, debounceMs: 60_000 });
    cache.observe(KEY, ok([user("a", "一")], true, { partial: { turnId: "t1", text: "写到一半", thinking: "", stopped: true } }));
    cache.observe(KEY, ok([], false, { partial: { turnId: "t2", text: "正在写", thinking: "" } }));
    await cache.flush();
    cache.release(KEY);
    const loaded = await new ViewCache({ dir }).load(KEY);
    assert.ok(loaded !== null);
    assert.deepEqual(texts(loaded), ["一"]);
    assert.equal(loaded.partial ?? null, null);
    assert.equal(JSON.stringify(loaded).includes("写到一半"), false);
    assert.equal((await readFile(join(dir, (await jsonFiles())[0] ?? ""), "utf8")).includes("写到一半"), false);
  });
});
