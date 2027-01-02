/** 本机一侧算「这条会话产出了哪些文件」（localOutputs）与对账上传（syncSessionFiles），不经助手 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIRROR_FILE_MAX_BYTES, MIRROR_FILES_MAX, type MirrorFilesIndex } from "../../shared/cloud-mirror.ts";
import { emptyStatusDigestState, type StatusDigestState } from "../../shared/status-digest.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { StatusDigestStore } from "../session/status-digest.ts";
import { SessionStore } from "../session/store.ts";
import { BLANK_LOG_ID, CHILDREN_UNKNOWN, DIGEST_UNKNOWN, localOutputs, localOutputsDeps, outputIdOf, sha256OfFile, syncSessionFiles, type FilesSyncCall, type LocalOutput, type ReadableOutput } from "./mirror-files.ts";
import { NO_SYMLINKS } from "../../shared/test-env.test-util.ts";
import { NO_FIFO, READ_FLAGS, makeFifo, releaseFifo, streamClosingFd, watchOpens, within } from "../fifo.test-util.ts";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";

const S = "11111111-1111-4111-8111-111111111111";
const KID = "22222222-2222-4222-8222-222222222222";

let root = "";
let work = "";
let outside = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orbita-mirror-files-")));
  work = join(root, "work");
  outside = join(root, "outside");
  await mkdir(work, { recursive: true });
  await mkdir(outside, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function meta(id: string, title: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title,
    titleSource: "derived",
    stats: null,
    cwd: work,
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId: null,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  };
}

/** 一份真的日志：回答里点了名、文件账里改过的文档 = 摘要里的 docs（摘要从日志算，不手写 status.json） */
function outputsLog(id: string, docs: readonly string[]): string {
  const records = [
    { role: "user", id: `u-${id}`, timestamp: 1, content: [{ type: "text", text: "做一份报告" }] },
    { role: "assistant", id: `a-${id}`, timestamp: 2, status: "complete", content: [{ type: "text", text: docs.join("\n") }] },
    { role: "file-turn", id: `f-${id}`, timestamp: 3, changes: docs.map((path) => ({ path, before: { kind: "absent" }, after: { kind: "absent" }, added: 1, removed: 0 })) },
  ];
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

function digest(patch: Partial<StatusDigestState["outputs"]>): StatusDigestState {
  const state = emptyStatusDigestState();
  return { ...state, outputs: { ...state.outputs, ...patch } };
}

describe("localOutputs：与状态卡「产出」同一个口径", () => {
  test("自己的与子会话的（by = 子会话标题）；看板不算；只认落在根里的普通文件——外面的、软链出去的、目录、不在了的都不算", { skip: NO_SYMLINKS }, async () => {
    await writeFile(join(work, "report.md"), "报告");
    await writeFile(join(work, "chart.png"), "png");
    await writeFile(join(outside, "secret.md"), "私密");
    await symlink(join(outside, "secret.md"), join(work, "link.md"));
    await mkdir(join(work, "folder.md"));
    const own = digest({ docs: [join(work, "report.md"), join(outside, "secret.md"), join(work, "link.md"), join(work, "folder.md"), join(work, "gone.md")], boards: [["board:看板", { title: "看板", at: 1, plugin: null, boardCall: null } as never]] });
    const kid = digest({ edited: ["chart.png"] });
    const out = await localOutputs(
      {
        digests: async () => ({ [S]: own, [KID]: kid }),
        children: async () => [meta(KID, "画图的子会话", { parentId: S })],
        roots: async () => [work],
      },
      meta(S, "主"),
    );
    const readable = out.filter((file): file is ReadableOutput => file.missing === undefined);
    assert.deepEqual(
      readable.map((file) => [file.name, file.kind, file.by]).sort(),
      [
        ["chart.png", "image", "画图的子会话"],
        ["report.md", "doc", null],
      ],
    );
    assert.deepEqual(
      out.filter((file) => file.missing !== undefined).map((file) => file.missing),
      ["known", "known", "known"],
      "外面的（软链出去的是同一份）、目录、不在了的：确知这一轮不在 index 里",
    );
    const report = readable.find((file) => file.name === "report.md");
    assert.equal(report?.id, outputIdOf(join(work, "report.md")));
    assert.equal(report?.size, Buffer.byteLength("报告"));
  });

  test("没有摘要（没跑过）/ 没有产出 → 空，不去算根", async () => {
    let asked = 0;
    const out = await localOutputs({ digests: async () => ({ [S]: null }), children: async () => [], roots: async () => (asked++, [work]) }, meta(S, "主"));
    assert.deepEqual(out, []);
    assert.equal(asked, 0);
  });
});

describe("日志此刻读不出来（同步盘改名、备份工具挪走、盘没挂上）：不知道有哪些产出，不是没有产出", () => {
  async function sessionOnDisk(dir: string, id: string, outputs: string[]): Promise<void> {
    await writeFile(join(dir, `${id}.meta.json`), "{}");
    await writeFile(join(dir, `${id}.jsonl`), outputsLog(id, outputs));
    const writer = new StatusDigestStore(dir, { persistDelayMs: 0 });
    await writer.digests([id]);
    await writer.flush();
  }

  test("meta 在、日志不在：摘要回 unknown（重启后第一次读、读过之后才不见的都是）；localOutputs 回 DIGEST_UNKNOWN，对账一条都不发、index 原样", async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    await writeFile(join(work, "report.md"), "报告");
    await sessionOnDisk(dir, S, [join(work, "report.md")]);
    const deps = (store: StatusDigestStore) => ({ digests: (ids: readonly string[]) => store.outputDigests(ids), children: async () => [], roots: async () => [work] });
    const warm = new StatusDigestStore(dir);
    const before = await localOutputs(deps(warm), meta(S, "主"));
    assert.deepEqual(before.map((file) => file.missing ?? "readable"), ["readable"]);
    const cloud: MirrorFilesIndex = { v: 1, files: [{ id: outputIdOf(join(work, "report.md")), name: "report.md", kind: "doc", size: 6, mtime: 1, sha256: "a".repeat(64), by: null }] };
    await rename(join(dir, `${S}.jsonl`), join(dir, `${S}.jsonl.moved`));
    for (const store of [warm, new StatusDigestStore(dir)]) {
      assert.equal((await store.outputDigests([S]))[S], "unknown");
      const out = await localOutputs(deps(store), meta(S, "主"));
      assert.deepEqual(out, [DIGEST_UNKNOWN]);
      const calls: string[] = [];
      const result = await syncSessionFiles({ sessionId: S, local: out, cloud, call: (async (cmd: string) => (calls.push(cmd), {})) as FilesSyncCall, budget: 1e9 });
      assert.deepEqual(calls, [], "不发空的 mirror-files-set");
      assert.deepEqual(result.index, cloud);
    }
    const fresh = new StatusDigestStore(dir);
    assert.deepEqual((await fresh.digests([S]))[S]?.outputs.docs, [join(work, "report.md")], "状态卡读盘上记下的那份，不是空的");
    await rename(join(dir, `${S}.jsonl.moved`), join(dir, `${S}.jsonl`));
    assert.notEqual((await fresh.outputDigests([S]))[S], "unknown", "日志回来了就照常");
  });

  test("日志在、却读不出来（这里它的位置上是个目录，同 EACCES / EIO）：unknown，不是 null（没了）", async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    await sessionOnDisk(dir, S, [join(work, "report.md")]);
    await rm(join(dir, `${S}.jsonl`));
    await rm(join(dir, `${S}.status.json`));
    await mkdir(join(dir, `${S}.jsonl`));
    assert.equal((await new StatusDigestStore(dir).outputDigests([S]))[S], "unknown");
  });

  test("上传产出用的 deps（index.ts 接的就是它）：日志读不出来时给的是 unknown，localOutputs 回 DIGEST_UNKNOWN", async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    await writeFile(join(work, "report.md"), "报告");
    await sessionOnDisk(dir, S, [join(work, "report.md")]);
    await rm(join(dir, `${S}.jsonl`));
    const deps = localOutputsDeps(new StatusDigestStore(dir), async () => [], async () => [work]);
    assert.deepEqual(await localOutputs(deps, meta(S, "主")), [DIGEST_UNKNOWN]);
  });

  test("子会话的日志读不出来同样不知道；meta 与日志都不在（删了）才是没有", async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    await sessionOnDisk(dir, S, []);
    await sessionOnDisk(dir, KID, [join(work, "kid.md")]);
    await rm(join(dir, `${KID}.jsonl`));
    const store = new StatusDigestStore(dir);
    const deps = { digests: (ids: readonly string[]) => store.outputDigests(ids), children: async () => [meta(KID, "子", { parentId: S })], roots: async () => [work] };
    assert.deepEqual(await localOutputs(deps, meta(S, "主")), [DIGEST_UNKNOWN]);
    await rm(join(dir, `${KID}.meta.json`));
    await rm(join(dir, `${KID}.status.json`));
    assert.equal((await new StatusDigestStore(dir).outputDigests([KID]))[KID], null);
  });

  test("日志不在、meta 的 stat 出的错不是「不在」（软链绕成圈）：unknown，不是 null；不发空的 mirror-files-set", { skip: NO_SYMLINKS }, async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    await symlink(join(dir, `${S}.meta.json`), join(dir, `${S}.meta.json`));
    const store = new StatusDigestStore(dir);
    assert.equal((await store.outputDigests([S]))[S], "unknown");
    const out = await localOutputs(localOutputsDeps(store, async () => [], async () => [work]), meta(S, "主"));
    assert.deepEqual(out, [DIGEST_UNKNOWN]);
    const cloud: MirrorFilesIndex = { v: 1, files: [{ id: outputIdOf(join(work, "report.md")), name: "report.md", kind: "doc", size: 6, mtime: 1, sha256: "a".repeat(64), by: null }] };
    const calls: string[] = [];
    const result = await syncSessionFiles({ sessionId: S, local: out, cloud, call: (async (cmd: string) => (calls.push(cmd), {})) as FilesSyncCall, budget: 1e9 });
    assert.deepEqual(calls, []);
    assert.deepEqual(result.index, cloud);
  });
});

describe("日志读不出来的那一次不被记成「没有产出」：第二次、第三次对账也一项不删", () => {
  const fsc = createRequire(import.meta.url)("node:fs") as typeof Fs;
  const realCreateReadStream = fsc.createReadStream;
  const lockedLogs = new Set<string>();
  const lock = (path: string): void => {
    lockedLogs.add(path);
    fsc.createReadStream = ((path: Parameters<typeof realCreateReadStream>[0], options?: Parameters<typeof realCreateReadStream>[1]) => {
      const key = String(path);
      if (!lockedLogs.has(key)) return realCreateReadStream(path, options);
      return streamClosingFd(options, {
        read() {
          this.destroy(Object.assign(new Error(`EBUSY: resource busy or locked, open '${key}'`), { code: "EBUSY", syscall: "open", path: key }));
        },
      });
    }) as typeof realCreateReadStream;
    syncBuiltinESMExports();
  };
  const unlock = (): void => {
    lockedLogs.clear();
    fsc.createReadStream = realCreateReadStream;
    syncBuiltinESMExports();
  };
  afterEach(unlock);

  const spoils: readonly (readonly [string, string, (log: string) => Promise<void>, (log: string) => Promise<void>])[] = [
    ["空日志被独占（EBUSY）", "", async (log) => lock(log), async () => unlock()],
    ["非空日志被独占（EBUSY）", `${JSON.stringify({ role: "user", id: "u-1", timestamp: 1, content: [{ type: "text", text: "做一份报告" }] })}\n`, async (log) => lock(log), async () => unlock()],
    ["日志的位置上是个目录", "", async (log) => (await rm(log), await mkdir(log)), async (log) => (await rm(log, { recursive: true }), await writeFile(log, ""))],
  ];
  test("顶替的独占读错也把交给它的句柄关上", async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    const log = join(dir, `${S}.jsonl`);
    await writeFile(join(dir, `${S}.meta.json`), "{}");
    await writeFile(log, "");
    const watched = watchOpens(log);
    try {
      lock(log);
      const deps = localOutputsDeps(new StatusDigestStore(dir), async () => [], async () => [work]);
      assert.deepEqual(await localOutputs(deps, meta(S, "主")), [DIGEST_UNKNOWN]);
      assert.ok(watched.handles.length >= 1, "经 open 拿了句柄");
      assert.equal(await watched.open(), 0);
    } finally {
      watched.restore();
    }
  });

  for (const [how, text, spoil, repair] of spoils) test(`${how}、没有 status.json：同一个摘要 store 连着三轮都回 DIGEST_UNKNOWN，一次 mirror-files-set 都不发、index 原样；修好不重启就照常`, async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    const log = join(dir, `${S}.jsonl`);
    await writeFile(join(dir, `${S}.meta.json`), "{}");
    await writeFile(log, text);
    await spoil(log);
    const digests = new StatusDigestStore(dir);
    const deps = localOutputsDeps(digests, async () => [], async () => [work]);
    const cloud: MirrorFilesIndex = { v: 1, files: [{ id: outputIdOf(join(work, "report.md")), name: "report.md", kind: "doc", size: 6, mtime: 1, sha256: "a".repeat(64), by: null }] };
    for (const round of [1, 2, 3]) {
      const out = await localOutputs(deps, meta(S, "主"));
      assert.deepEqual(out, [DIGEST_UNKNOWN], `第 ${String(round)} 轮`);
      const calls: string[] = [];
      const result = await syncSessionFiles({ sessionId: S, local: out, cloud, call: (async (cmd: string) => (calls.push(cmd), {})) as FilesSyncCall, budget: 1e9 });
      assert.deepEqual(calls, [], `第 ${String(round)} 轮不发空的 mirror-files-set`);
      assert.deepEqual(result.index, cloud);
    }
    await repair(log);
    const back = (await digests.outputDigests([S]))[S];
    assert.ok(back !== null && back !== undefined && back !== "unknown", "读得出来之后同一个 store 回真的摘要");
  });
});

describe("子会话的 meta 读不出来（坏 JSON、读不了）：它不在列表里，但不是没有", () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof FsPromises;
  const realReadFile = fsp.readFile;
  const failing = new Map<string, string>();
  const injectReadError = (path: string, code: string): void => {
    failing.set(path, code);
    fsp.readFile = (async (...args: Parameters<typeof realReadFile>) => {
      const code = failing.get(String(args[0]));
      if (code !== undefined) throw Object.assign(new Error(`${code}: cannot read '${String(args[0])}'`), { code, syscall: "open", path: String(args[0]) });
      return realReadFile(...args);
    }) as typeof realReadFile;
    syncBuiltinESMExports();
  };
  const clearReadErrors = (): void => {
    failing.clear();
    fsp.readFile = realReadFile;
    syncBuiltinESMExports();
  };
  afterEach(clearReadErrors);
  const spoils: readonly (readonly [string, (path: string) => Promise<void>, (path: string, good: string) => Promise<void>])[] = [
    ["坏 JSON", (path) => writeFile(path, "{坏了"), (path, good) => writeFile(path, good)],
    ["它的位置上是个目录（读的时候 EISDIR）", async (path) => (await rm(path), await mkdir(path)), async (path, good) => (await rm(path, { recursive: true }), await writeFile(path, good))],
    ["被别的进程占着（EBUSY）", async (path) => injectReadError(path, "EBUSY"), async () => clearReadErrors()],
  ];
  for (const [how, spoil, repair] of spoils) test(`${how}：父会话的产出照传；互联电脑上对不上的（子会话的）一项不删；修好之后不重启就认得它`, async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    const sessions = new SessionStore(dir);
    await sessions.ensureSession(meta(S, "主"));
    await sessions.ensureSession(meta(KID, "子", { parentId: S }));
    const kidMeta = await readFile(join(dir, `${KID}.meta.json`), "utf8");
    await writeFile(join(work, "mine.md"), "主的");
    await writeFile(join(work, "kid.md"), "子的");
    await writeFile(join(dir, `${S}.jsonl`), outputsLog(S, [join(work, "mine.md")]));
    await writeFile(join(dir, `${KID}.jsonl`), outputsLog(KID, [join(work, "kid.md")]));
    await spoil(join(dir, `${KID}.meta.json`));
    const store = new SessionStore(dir);
    const digests = new StatusDigestStore(dir);
    const deps = localOutputsDeps(
      digests,
      async (id) => (await store.list()).filter((entry) => entry.parentId === id),
      async () => [work],
      async () => (await store.unreadableMetas()).size > 0,
    );
    assert.deepEqual((await store.list()).map((entry) => entry.id), [S]);
    const kidEntry = { id: outputIdOf(join(work, "kid.md")), name: "kid.md", kind: "doc" as const, size: 6, mtime: 1, sha256: "b".repeat(64), by: "子" };
    let cloud: MirrorFilesIndex = { v: 1, files: [kidEntry] };
    const sets: unknown[] = [];
    const call = (async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "mirror-files-set") sets.push(args["files"]);
      return cmd === "mirror-file-put" ? { done: true } : { files: args["files"] };
    }) as FilesSyncCall;
    for (const round of ["第一次", "第二次（什么都没变）"]) {
      assert.deepEqual([...(await store.unreadableMetas())], [KID], round);
      const out = await localOutputs(deps, (await store.readMeta(S)) ?? meta(S, "主"));
      assert.ok(out.includes(CHILDREN_UNKNOWN), round);
      const result = await syncSessionFiles({ sessionId: S, local: out, cloud, call, budget: 1e9 });
      assert.ok(result.index?.files.some((entry) => entry.id === kidEntry.id), `${round}：子会话那一项留着`);
      assert.ok(result.index?.files.some((entry) => entry.name === "mine.md"), `${round}：父会话自己的照传`);
      cloud = result.index ?? cloud;
    }
    assert.ok(sets.length >= 1 && sets.every((files) => Array.isArray(files) && files.some((entry: { id?: string }) => entry.id === kidEntry.id)));
    await repair(join(dir, `${KID}.meta.json`), kidMeta);
    const again = await localOutputs(deps, (await store.readMeta(S)) ?? meta(S, "主"));
    assert.ok(!again.includes(CHILDREN_UNKNOWN));
    assert.deepEqual((await store.list()).map((entry) => entry.id).sort(), [S, KID].sort(), "修好的子会话回到列表里");
    assert.ok(again.some((file) => file.missing === undefined && file.name === "kid.md"));
  });

  test("运行中子会话的 meta 坏了：没人读它时内存里那份照用、什么都不扣不删；下一次读或写它（打开、记一条、改名）就记作读不出来，写不上、对不上的留着；文件修好后再读就认回来、删了的照常去掉，不用重启", async () => {
    const dir = join(root, "sessions");
    await mkdir(dir);
    const sessions = new SessionStore(dir);
    await sessions.ensureSession(meta(S, "主"));
    await sessions.ensureSession(meta(KID, "子", { parentId: S }));
    await writeFile(join(work, "mine.md"), "主的");
    await writeFile(join(work, "kid.md"), "子的");
    for (const [id, name] of [[S, "mine.md"], [KID, "kid.md"]] as const) {
      await writeFile(join(dir, `${id}.jsonl`), outputsLog(id, [join(work, name)]));
    }
    const deps = localOutputsDeps(
      new StatusDigestStore(dir),
      async (id) => (await sessions.list()).filter((entry) => entry.parentId === id),
      async () => [work],
      async () => (await sessions.unreadableMetas()).size > 0,
    );
    const names = (out: readonly LocalOutput[]): string[] => out.flatMap((file) => (file.missing === undefined ? [file.name] : [file.id])).sort();
    const calls: string[] = [];
    const call = (async (cmd: string, args: Record<string, unknown>) => (calls.push(cmd), cmd === "mirror-file-put" ? { done: true } : { files: args["files"] })) as FilesSyncCall;
    const first = await syncSessionFiles({ sessionId: S, local: await localOutputs(deps, meta(S, "主")), cloud: undefined, call, budget: 1e9 });
    assert.deepEqual(first.index?.files.map((entry) => entry.name).sort(), ["kid.md", "mine.md"]);
    const kidMeta = await readFile(sessions.metaPath(KID), "utf8");
    await writeFile(sessions.metaPath(KID), "{坏了");
    const quiet = await localOutputs(deps, meta(S, "主"));
    assert.deepEqual(names(quiet), ["kid.md", "mine.md"], "没人读它：内存里那份照用");
    calls.length = 0;
    const kept = await syncSessionFiles({ sessionId: S, local: quiet, cloud: first.index ?? undefined, call, budget: 1e9 });
    assert.deepEqual(calls, [], "什么都不扣、不重写");
    await sessions.rename(KID, "子（改名）");
    assert.equal(await readFile(sessions.metaPath(KID), "utf8"), "{坏了", "写之前先读它：读不出来就不写，不拿内存里那份盖掉");
    assert.deepEqual([...(await sessions.unreadableMetas())], [KID], "这一读就记作读不出来，不等重启");
    for (const round of ["第一次", "第二次"]) {
      const unsure = await localOutputs(deps, meta(S, "主"));
      assert.ok(unsure.includes(CHILDREN_UNKNOWN), round);
      const held = await syncSessionFiles({ sessionId: S, local: unsure, cloud: kept.index ?? undefined, call, budget: 1e9 });
      assert.ok(held.index?.files.some((entry) => entry.name === "kid.md"), `${round}：子会话那一项不删`);
    }
    await writeFile(sessions.metaPath(KID), kidMeta);
    assert.deepEqual([...(await sessions.unreadableMetas())], [], "修好后再读一遍就认回来");
    await rm(join(work, "kid.md"));
    const after = await localOutputs(deps, meta(S, "主"));
    assert.ok(!after.includes(CHILDREN_UNKNOWN));
    const cleaned = await syncSessionFiles({ sessionId: S, local: after, cloud: kept.index ?? undefined, call, budget: 1e9 });
    assert.deepEqual(cleaned.index?.files.map((entry) => entry.name), ["mine.md"], "删了的照常去掉");
  });

  test("整个会话目录不见了（盘没挂上）：谁都不算删了，摘要是 unknown 不是 null", async () => {
    const dir = join(root, "sessions-not-mounted");
    assert.equal((await new StatusDigestStore(dir).outputDigests([S]))[S], "unknown");
  });
});

describe("syncSessionFiles：变了的才传", () => {
  const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

  async function local(name: string, data: string | null, size?: number): Promise<ReadableOutput> {
    const path = join(work, name);
    await writeFile(path, data ?? "");
    if (size !== undefined) await truncate(path, size);
    return { id: outputIdOf(path), name, kind: "doc", size: size ?? Buffer.byteLength(data ?? ""), mtime: 100, by: null, path };
  }

  function recorder() {
    const calls: { cmd: string; args: Record<string, unknown>; body?: string }[] = [];
    const call = (async (cmd: string, args: Record<string, unknown>, body?: string) => {
      calls.push({ cmd, args, ...(body === undefined ? {} : { body }) });
      if (cmd === "mirror-file-put") return { done: true, partBytes: args["size"] };
      return { files: args["files"] };
    }) as FilesSyncCall;
    return { calls, call };
  }

  test("skipped 数的是这一轮没传成、要到点再对一次账的：不知道在不在、算不出 sha256、传的时候大小变了；超过上限、确知不在、子会话不知道（另有修好再收的路）不算", async () => {
    const cases: [string, () => Promise<LocalOutput>, number][] = [
      ["不知道在不在", async () => ({ id: "unknown-one", missing: "unknown" }), 1],
      ["摘要读不出来", async () => DIGEST_UNKNOWN, 1],
      ["算不出 sha256（文件不见了）", async () => ({ ...(await local("gone.md", "x")), path: join(work, "not-there.md") }), 1],
      ["传的时候大小变了", async () => ({ ...(await local("grew.md", "长了")), size: 1 }), 1],
      ["超过上限：只进清单", () => local("big.mp4", null, MIRROR_FILE_MAX_BYTES + 1), 0],
      ["确知不在了", async () => ({ id: "gone-one", missing: "known" }), 0],
      ["子会话的 meta 读不出来", async () => CHILDREN_UNKNOWN, 0],
      ["照常传上去", () => local("ok.md", "好的"), 0],
    ];
    for (const [label, make, expected] of cases) {
      for (const round of ["第一次", "第二次"]) {
        const result = await syncSessionFiles({ sessionId: S, local: [await make()], cloud: undefined, call: recorder().call, budget: 1e9 });
        assert.equal(result.skipped ?? 0, expected, `${label}：${round}`);
      }
    }
  });

  test("第一次：小的传内容（sha256 对得上）、超过上限的只进清单；同样的再对一次账：一次调用都没有", async () => {
    const small = await local("a.md", "第一版");
    const big = await local("b.mp4", null, MIRROR_FILE_MAX_BYTES + 1);
    const first = recorder();
    const result = await syncSessionFiles({ sessionId: S, local: [small, big], cloud: undefined, call: first.call, budget: 1e9 });
    assert.deepEqual(first.calls.map((entry) => entry.cmd), ["mirror-file-put", "mirror-files-set"]);
    assert.equal(first.calls[0]?.args["sha256"], sha("第一版"));
    assert.equal(Buffer.from(first.calls[0]?.body ?? "", "base64").toString("utf8"), "第一版");
    assert.deepEqual(result.index?.files.map((file) => [file.name, file.sha256 === null]), [
      ["a.md", false],
      ["b.mp4", true],
    ]);
    const second = recorder();
    await syncSessionFiles({ sessionId: S, local: [small, big], cloud: result.index ?? undefined, call: second.call, budget: 1e9 });
    assert.deepEqual(second.calls, []);
  });

  test("内容一样、只是改了修改时刻：重算 sha256 发现一样，不重传内容，只换清单", async () => {
    const small = await local("a.md", "同样");
    const first = recorder();
    const { index } = await syncSessionFiles({ sessionId: S, local: [small], cloud: undefined, call: first.call, budget: 1e9 });
    const touched = { ...small, mtime: 200 };
    const second = recorder();
    await syncSessionFiles({ sessionId: S, local: [touched], cloud: index ?? undefined, call: second.call, budget: 1e9 });
    assert.deepEqual(second.calls.map((entry) => entry.cmd), ["mirror-files-set"]);
  });

  test("大小没变、内容改了（修改时刻变了）：重算出新的 sha256，重传内容", async () => {
    const small = await local("a.md", "甲版");
    const first = recorder();
    const { index } = await syncSessionFiles({ sessionId: S, local: [small], cloud: undefined, call: first.call, budget: 1e9 });
    await writeFile(small.path, "乙版");
    const edited = { ...small, mtime: 200 };
    const second = recorder();
    const result = await syncSessionFiles({ sessionId: S, local: [edited], cloud: index ?? undefined, call: second.call, budget: 1e9 });
    assert.deepEqual(second.calls.map((entry) => entry.cmd), ["mirror-file-put", "mirror-files-set"]);
    assert.equal(second.calls[0]?.args["sha256"], sha("乙版"));
    assert.equal(result.index?.files[0]?.sha256, sha("乙版"));
  });

  test("这一轮的字节预算用完：后面的不传，清单不提交（下一轮接着来）", async () => {
    const one = await local("one.md", "x".repeat(100));
    const two = await local("two.md", "y".repeat(100));
    const { calls, call } = recorder();
    const result = await syncSessionFiles({ sessionId: S, local: [one, two], cloud: undefined, call, budget: 150 });
    assert.equal(result.index, null);
    assert.deepEqual(calls.map((entry) => entry.cmd), ["mirror-file-put"]);
  });

  test("本机那一份读的途中变了（大小对不上）：这一份这一轮跳过，不进清单", async () => {
    const small = await local("a.md", "原来的");
    await writeFile(small.path, "变长了很多很多");
    const { calls, call } = recorder();
    const result = await syncSessionFiles({ sessionId: S, local: [small], cloud: undefined, call, budget: 1e9 });
    assert.deepEqual(calls.map((entry) => entry.cmd), []);
    assert.deepEqual(result.index?.files, []);
  });
});

const PERMISSION_BITS: string | false = process.platform === "win32" ? "靠 chmod 000 造出读不出来，Windows 上权限位不起作用" : false;

describe("读不出来不等于不在了：index 只因确知不在了才少一项", () => {
  /** 状态卡的产出是新的在前：paths 按状态卡的顺序给，摘要里记的是反过来的先后 */
  const outputsOf = (paths: readonly string[], roots: readonly string[]): Promise<LocalOutput[]> =>
    localOutputs({ digests: async () => ({ [S]: digest({ docs: [...paths].reverse() }) }), children: async () => [], roots: async () => roots }, meta(S, "主"));

  function helperLike() {
    const sets: string[][] = [];
    const call = (async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "mirror-file-put") return { done: true, partBytes: args["size"] };
      const files = args["files"] as { name: string }[];
      sets.push(files.map((file) => file.name));
      return { files };
    }) as FilesSyncCall;
    return { sets, call };
  }

  async function sync(paths: readonly string[], roots: readonly string[], cloud: MirrorFilesIndex | undefined, call: FilesSyncCall): Promise<MirrorFilesIndex | undefined> {
    const result = await syncSessionFiles({ sessionId: S, local: await outputsOf(paths, roots), cloud, call, budget: 1e12 });
    return result.index ?? undefined;
  }

  const names = (index: MirrorFilesIndex | undefined): string[] => (index?.files ?? []).map((file) => file.name);

  async function locked<T>(dir: string, run: () => Promise<T>): Promise<T> {
    await chmod(dir, 0o000);
    try {
      return await run();
    } finally {
      await chmod(dir, 0o755);
    }
  }

  test("根解析不了（同步盘把文件夹改了名 / 盘没挂上 / 没权限）：根下面的一项都不少，一次 mirror-files-set 都不发", async () => {
    const ws = join(root, "ws");
    const project = join(ws, "project");
    await mkdir(project, { recursive: true });
    const paths = [join(project, "a.md"), join(project, "b.md")];
    for (const path of paths) await writeFile(path, path);
    const { sets, call } = helperLike();
    const first = await sync(paths, [project], undefined, call);
    assert.deepEqual(names(first), ["a.md", "b.md"]);
    await rename(project, join(ws, "project (renamed)"));
    const missing = await outputsOf(paths, [project]);
    assert.deepEqual(missing.map((file) => file.missing), ["unknown", "unknown"]);
    const renamed = await sync(paths, [project], first, call);
    assert.deepEqual(names(renamed), ["a.md", "b.md"]);
    await rename(join(ws, "project (renamed)"), project);
    if (process.platform !== "win32") {
      const denied = await locked(ws, () => sync(paths, [project], renamed, call));
      assert.deepEqual(names(denied), ["a.md", "b.md"]);
    }
    assert.equal(sets.length, 1, "只有第一次");
  });

  test("一份读不出来（上级目录没权限、内容读不了）：沿用 index 里记着的那一项；别的照常换", { skip: PERMISSION_BITS }, async () => {
    const sub = join(work, "sub");
    await mkdir(sub);
    const a = join(work, "a.md");
    const b = join(sub, "b.md");
    const c = join(work, "c.md");
    await writeFile(a, "甲");
    await writeFile(b, "乙");
    await writeFile(c, "丙");
    const { sets, call } = helperLike();
    const first = await sync([a, b, c], [work], undefined, call);
    const before = first?.files.find((file) => file.name === "b.md");
    await writeFile(a, "甲改过了");
    await utimes(a, new Date(), new Date(Date.now() + 5000));
    const second = await locked(sub, () => sync([a, b, c], [work], first, call));
    assert.deepEqual(names(second), ["a.md", "b.md", "c.md"]);
    assert.deepEqual(second?.files.find((file) => file.name === "b.md"), before, "b 的那一项原样留着");
    await writeFile(c, "丙也改过了，长一点");
    await utimes(c, new Date(), new Date(Date.now() + 9000));
    const third = await locked(c, () => sync([a, b, c], [work], second, call));
    assert.deepEqual(third?.files.find((file) => file.name === "c.md"), second?.files.find((file) => file.name === "c.md"), "读不了内容：沿用旧的那一项");
    assert.deepEqual(sets.at(-1), ["a.md", "b.md", "c.md"]);
  });

  test("传到一半本机那份变了（大小对不上）：沿用 index 里记着的那一项，不从 index 里去掉", async () => {
    const a = join(work, "a.md");
    await writeFile(a, "原来的");
    const { sets, call } = helperLike();
    const first = await sync([a], [work], undefined, call);
    await writeFile(a, "改过的");
    await utimes(a, new Date(), new Date(Date.now() + 5000));
    const listed = await outputsOf([a], [work]);
    await writeFile(a, "又改了，长了很多很多");
    const second = await syncSessionFiles({ sessionId: S, local: listed, cloud: first, call, budget: 1e12 });
    assert.deepEqual(second.index, first);
    assert.equal(sets.length, 1);
  });

  test("真删了的（根读得到、文件自己 ENOENT，连上级目录一起删也算）：下一次就从 index 里去掉；全删了发空清单", async () => {
    const sub = join(work, "sub");
    await mkdir(sub);
    const a = join(work, "a.md");
    const b = join(work, "b.md");
    const c = join(sub, "c.md");
    for (const path of [a, b, c]) await writeFile(path, path);
    const { sets, call } = helperLike();
    const first = await sync([a, b, c], [work], undefined, call);
    await rm(b);
    await rm(sub, { recursive: true });
    const second = await sync([a, b, c], [work], first, call);
    assert.deepEqual(names(second), ["a.md"]);
    await rm(a);
    const third = await sync([a, b, c], [work], second, call);
    assert.deepEqual(names(third), []);
    assert.deepEqual(sets, [["a.md", "b.md", "c.md"], ["a.md"], []]);
  });

  test("经软链进来的那一份、软链指向的盘不在了：不知道，不去掉；那个盘是一个根、文件夹还在也一样", async () => {
    const usb = join(root, "usb");
    await mkdir(usb);
    await symlink(usb, join(work, "drive"), "junction");
    const x = join(work, "drive", "x.pdf");
    const a = join(work, "a.md");
    await writeFile(x, "pdf");
    await writeFile(a, "a");
    const { sets, call } = helperLike();
    const first = await sync([a, x], [work, usb], undefined, call);
    assert.deepEqual(names(first), ["a.md", "x.pdf"]);
    await rename(usb, join(root, "usb-away"));
    assert.deepEqual((await outputsOf([a, x], [work, usb])).map((file) => file.missing ?? "readable"), ["readable", "unknown"]);
    const second = await sync([a, x], [work, usb], first, call);
    assert.deepEqual(names(second), ["a.md", "x.pdf"]);
    const project = join(root, "mnt", "disk", "project");
    await mkdir(project, { recursive: true });
    const y = join(project, "y.md");
    await writeFile(y, "y");
    const third = await sync([a, y], [root, project], undefined, call);
    await rm(project, { recursive: true });
    assert.deepEqual((await outputsOf([a, y], [root, project])).map((file) => file.missing ?? "readable"), ["readable", "unknown"], "y 落在解析不了的根下面：哪怕上一级在、外层的根读得到");
    const fourth = await sync([a, y], [root, project], third, call);
    assert.deepEqual(names(fourth), ["a.md", "y.md"]);
    assert.equal(sets.length, 2, "只有两次第一次");
  });

  test(`超过 ${String(MIRROR_FILES_MAX)} 份：读不出来的占着它那一格，后面的挤不进来；真删了才让出来，之后两轮都不再变`, { skip: PERMISSION_BITS }, async () => {
    const paths: string[] = [];
    for (let index = 0; index < MIRROR_FILES_MAX + 2; index += 1) {
      const dir = join(work, String(index).padStart(3, "0"));
      await mkdir(dir);
      const path = join(dir, `${String(index).padStart(3, "0")}.md`);
      await writeFile(path, String(index));
      paths.push(path);
    }
    const { sets, call } = helperLike();
    const first = await sync(paths, [work], undefined, call);
    assert.equal(first?.files.length, MIRROR_FILES_MAX);
    assert.equal(first?.files.at(-1)?.name, `${String(MIRROR_FILES_MAX - 1).padStart(3, "0")}.md`, "顺序：状态卡的顺序（新的在前），前 200 份");
    const third = join(work, "003");
    const second = await locked(third, () => sync(paths, [work], first, call));
    assert.deepEqual(second, first);
    await writeFile(paths[0] ?? "", "第一份改过了");
    await utimes(paths[0] ?? "", new Date(), new Date(Date.now() + 5000));
    const edited = await locked(third, () => sync(paths, [work], second, call));
    assert.equal(sets.length, 2, "读不出来的那一份占着格子，别的改动照常提交");
    assert.deepEqual(names(edited), names(first));
    const back = await sync(paths, [work], edited, call);
    assert.deepEqual(back, edited);
    await rm(third, { recursive: true });
    const after = await sync(paths, [work], back, call);
    assert.equal(after?.files.length, MIRROR_FILES_MAX);
    assert.ok(!names(after).includes("003.md"));
    assert.equal(after?.files.at(-1)?.name, `${String(MIRROR_FILES_MAX).padStart(3, "0")}.md`, "第 201 份补进来");
    assert.deepEqual(await sync(paths, [work], after, call), after);
    assert.deepEqual(await sync(paths, [work], after, call), after);
    assert.equal(sets.length, 3);
  });

  test("有一个根解析不了：realpath 落在所有读得到的根外面的那一份也可能在它下面，不去掉", async () => {
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    const q = join(elsewhere, "q.md");
    const a = join(work, "a.md");
    await writeFile(q, "q");
    await writeFile(a, "a");
    const { sets, call } = helperLike();
    const first = await sync([a, q], [work, elsewhere], undefined, call);
    assert.deepEqual(names(first), ["a.md", "q.md"]);
    const gone = join(root, "drive-not-mounted");
    assert.deepEqual((await outputsOf([a, q], [work, gone])).map((file) => file.missing ?? "readable"), ["readable", "unknown"]);
    assert.deepEqual((await outputsOf([a, q], [work])).map((file) => file.missing ?? "readable"), ["readable", "known"], "根都读得到：确知不在根里");
    assert.deepEqual(await sync([a, q], [work, gone], first, call), first);
    assert.equal(sets.length, 1);
  });

  test("读不出来、又对不上 index 里哪一项（经软链进来的、真身那边没权限）：index 里没被确知去掉的一项都不少", { skip: PERMISSION_BITS }, async () => {
    const real = join(work, "real");
    await mkdir(real);
    await symlink(real, join(work, "via"), "junction");
    const z = join(work, "via", "z.md");
    const a = join(work, "a.md");
    const b = join(work, "b.md");
    await writeFile(z, "z");
    await writeFile(a, "a");
    await writeFile(b, "b");
    const { sets, call } = helperLike();
    const first = await sync([z, a, b], [work], undefined, call);
    assert.deepEqual(names(first), ["z.md", "a.md", "b.md"]);
    await rm(b);
    const second = await locked(real, () => sync([z, a, b], [work], first, call));
    assert.deepEqual(names(second), ["a.md", "z.md"], "z 留着（排到后面），删了的 b 去掉");
    assert.deepEqual(sets.at(-1), ["a.md", "z.md"]);
  });

  test("守卫：无论怎么组合，发出去的 index 不超过上限，互联电脑上没被确知去掉的一项（有对不上的未知时）都不少；不因为满了整轮不换", async () => {
    const source = (await readFile(new URL("./mirror-files.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
    assert.ok(!/entries\.length > MIRROR_FILES_MAX/.test(source), "不再因为凑出来超了就整轮不换");
    let seed = 7;
    const next = (bound: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % bound;
    };
    const path = join(work, "any.mp4");
    await writeFile(path, "");
    await truncate(path, MIRROR_FILE_MAX_BYTES + 1);
    for (let round = 0; round < 60; round += 1) {
      const cloudCount = next(MIRROR_FILES_MAX + 1);
      const files = Array.from({ length: cloudCount }, (_, index) => ({ id: `c${index.toString(16).padStart(15, "0")}`, name: `${String(index)}.mp4`, kind: "video" as const, size: MIRROR_FILE_MAX_BYTES + 1, mtime: 1, sha256: null, by: null }));
      const cloud: MirrorFilesIndex = { v: 1, files };
      const local: LocalOutput[] = [];
      const known = new Set<string>();
      for (const entry of files) {
        const pick = next(8);
        if (pick === 0) {
          local.push({ id: entry.id, missing: "known" });
          known.add(entry.id);
        } else if (pick <= 2) local.push({ id: entry.id, missing: "unknown" });
      }
      const unsure = next(2) === 0;
      if (unsure) local.push({ id: "u".repeat(16), missing: "unknown" });
      for (let index = 0, count = next(80); index < count && local.length < MIRROR_FILES_MAX; index += 1) {
        local.push({ id: `n${index.toString(16).padStart(15, "0")}`, name: `new-${String(index)}.mp4`, kind: "video", size: MIRROR_FILE_MAX_BYTES + 1, mtime: 2, by: null, path });
      }
      const { sets, call } = helperLike();
      const result = await syncSessionFiles({ sessionId: S, local, cloud, call, budget: 1e12 });
      const ids = new Set(result.index?.files.map((entry) => entry.id));
      assert.ok(ids.size <= MIRROR_FILES_MAX, `第 ${String(round)} 轮超了上限`);
      for (const entry of files) {
        const listed = local.some((file) => file.id === entry.id && file.missing !== "known");
        if (!known.has(entry.id) && (listed || unsure)) assert.ok(ids.has(entry.id), `第 ${String(round)} 轮丢了留着的 ${entry.id}`);
        if (known.has(entry.id)) assert.ok(!ids.has(entry.id), `第 ${String(round)} 轮确知不在的还在`);
      }
      assert.ok(sets.every((set) => set.length <= MIRROR_FILES_MAX));
    }
  });

  test(`对不上的都留着、index 已满 ${String(MIRROR_FILES_MAX)} 项：留着的一项不少，已有项的更新与确知不在的照常换，新的按顺序填空出来的位置，填不下的这一轮不传（leftOut）`, async () => {
    const old = (index: number) => ({ id: index.toString(16).padStart(16, "0"), name: `${String(index)}.mp4`, kind: "video" as const, size: MIRROR_FILE_MAX_BYTES + 1, mtime: 1, sha256: null, by: null });
    const cloud: MirrorFilesIndex = { v: 1, files: Array.from({ length: MIRROR_FILES_MAX }, (_, index) => old(index)) };
    const bigFile = async (name: string): Promise<ReadableOutput> => {
      const path = join(work, name);
      await writeFile(path, "");
      await truncate(path, MIRROR_FILE_MAX_BYTES + 1);
      return { id: outputIdOf(path), name, kind: "video", size: MIRROR_FILE_MAX_BYTES + 1, mtime: 2, by: null, path };
    };
    const first = await bigFile("first-new.mp4");
    const second = await bigFile("second-new.mp4");
    const updated = { ...(await bigFile("0.mp4")), id: old(0).id, mtime: 9 };
    const gone = old(1).id;
    const local: LocalOutput[] = [{ id: "f".repeat(16), missing: "unknown" }, updated, { id: gone, missing: "known" }, first, second];
    const { sets, call } = helperLike();
    const result = await syncSessionFiles({ sessionId: S, local, cloud, call, budget: 1e12 });
    assert.equal(sets.length, 1, "index 照常换");
    const ids = result.index?.files.map((entry) => entry.id) ?? [];
    assert.ok(ids.length <= MIRROR_FILES_MAX);
    assert.ok(!ids.includes(gone), "确知不在的去掉");
    assert.equal(result.index?.files.find((entry) => entry.id === old(0).id)?.mtime, 9, "已有项照常更新");
    for (let index = 2; index < MIRROR_FILES_MAX; index += 1) assert.ok(ids.includes(old(index).id), `留着的 ${String(index)} 不少`);
    assert.ok(ids.includes(first.id), "新的填进空出来的那一格");
    assert.ok(!ids.includes(second.id), "填不下的不进");
    assert.equal(result.leftOut, 1);
    const again = await syncSessionFiles({ sessionId: S, local, cloud: result.index ?? undefined, call, budget: 1e12 });
    assert.equal(sets.length, 1, "第二次：一样的，不再发");
    assert.equal(again.leftOut, 1);
    assert.deepEqual(again.index, result.index);
    const freed: LocalOutput[] = [...local, { id: old(2).id, missing: "known" }];
    const third = await syncSessionFiles({ sessionId: S, local: freed, cloud: again.index ?? undefined, call, budget: 1e12 });
    assert.ok(third.index?.files.some((entry) => entry.id === second.id), "位置空出来之后下一轮补上");
    assert.equal(third.leftOut, 0);
  });
});

describe("日志一条完整的记录都没有的会话（blank）：index 里记在它名下的原样留着", () => {
  let dir = "";
  afterEach(async () => {
    if (dir !== "") await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  /** 父会话的日志 0 字节、没有 status.json（blank）；子会话的日志点了名 kidDocs */
  async function blankParent(kidDocs: readonly string[]): Promise<LocalOutput[]> {
    const dir = join(root, "sessions");
    await mkdir(dir);
    const sessions = new SessionStore(dir);
    await sessions.ensureSession(meta(S, "主"));
    await sessions.ensureSession(meta(KID, "子", { parentId: S }));
    await writeFile(join(dir, `${S}.jsonl`), "");
    await writeFile(join(dir, `${KID}.jsonl`), outputsLog(KID, kidDocs));
    const deps = localOutputsDeps(new StatusDigestStore(dir), async (id) => (await sessions.list()).filter((entry) => entry.parentId === id), async () => [work]);
    const local = await localOutputs(deps, meta(S, "主"));
    assert.deepEqual(local[0], { id: BLANK_LOG_ID, missing: "blank", by: null }, "父会话排在前面，是 blank");
    return local;
  }
  const entryOf = (name: string, by: string | null, size: number): MirrorFilesIndex["files"][number] => ({ id: outputIdOf(join(work, name)), name, kind: "doc", size, mtime: 1, sha256: "a".repeat(64), by });
  const callRecording = (sets: unknown[][]): FilesSyncCall =>
    (async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "mirror-files-set") sets.push(args["files"] as unknown[]);
      return cmd === "mirror-file-put" ? { done: true } : { files: args["files"] };
    }) as FilesSyncCall;

  test("index 里记在它名下的一份，这一轮子会话在本机写了同一个路径：只出现一次，是本机这一份（子会话名下、新的大小），不是记着的旧样子；它名下别的照留", async () => {
    await writeFile(join(work, "shared.md"), "子会话重写了这一份");
    const local = await blankParent([join(work, "shared.md")]);
    const cloud: MirrorFilesIndex = { v: 1, files: [entryOf("other.md", null, 5), entryOf("shared.md", null, 3)] };
    for (const round of [1, 2]) {
      const sets: unknown[][] = [];
      const result = await syncSessionFiles({ sessionId: S, local, cloud, call: callRecording(sets), budget: 1e9 });
      const files = result.index?.files ?? [];
      const shared = files.filter((entry) => entry.name === "shared.md");
      assert.equal(shared.length, 1, `第 ${String(round)} 次：只一次`);
      assert.equal(shared[0]?.by, "子", `第 ${String(round)} 次：本机这一份`);
      assert.equal(shared[0]?.size, Buffer.byteLength("子会话重写了这一份"));
      assert.notEqual(shared[0]?.sha256, "a".repeat(64));
      assert.deepEqual(files.map((entry) => entry.name), ["other.md", "shared.md"], `第 ${String(round)} 次`);
      assert.equal(new Set(files.map((entry) => entry.id)).size, files.length, "id 不重");
    }
  });

  test("index 里记在它名下的一份，本机确知不在了（子会话点了名、根里已经没有）：这一份不留，它名下别的照留", async () => {
    const local = await blankParent([join(work, "gone.md")]);
    assert.ok(local.some((file) => file.missing === "known" && file.id === outputIdOf(join(work, "gone.md"))), "本机确知不在");
    const cloud: MirrorFilesIndex = { v: 1, files: [entryOf("other.md", null, 5), entryOf("gone.md", null, 3)] };
    const sets: unknown[][] = [];
    const result = await syncSessionFiles({ sessionId: S, local, cloud, call: callRecording(sets), budget: 1e9 });
    assert.deepEqual(result.index?.files.map((entry) => entry.name), ["other.md"]);
  });

  test(`index 已满 ${String(MIRROR_FILES_MAX)} 项、其中有它名下的：它的那几项占着位置，新的一份这一轮挤不进来（leftOut），index 一项不多一项不少`, async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-blank-full-"));
    const path = join(dir, "new.md");
    await writeFile(path, "new");
    const files = Array.from({ length: MIRROR_FILES_MAX }, (_, index) => ({ id: `id${String(index)}`, name: `${String(index)}.md`, kind: "file" as const, size: 1, mtime: 1, sha256: "a".repeat(64), by: index < 3 ? "子一" : null }));
    const cloud: MirrorFilesIndex = { v: 1, files };
    const local: LocalOutput[] = [
      { id: BLANK_LOG_ID, missing: "blank", by: "子一" },
      ...files.slice(3).map((entry) => ({ id: entry.id, name: entry.name, kind: entry.kind, size: 1, mtime: 1, by: null, path })),
      { id: "fresh", name: "new.md", kind: "file", size: 3, mtime: 2, by: null, path },
    ];
    const calls: string[] = [];
    const call = (async (cmd: string, args: Record<string, unknown>) => (calls.push(cmd), cmd === "mirror-file-put" ? { done: true } : { files: args["files"] })) as FilesSyncCall;
    const result = await syncSessionFiles({ sessionId: S, local, cloud, call, budget: 1e9 });
    assert.equal(result.leftOut, 1, "the new one waits for room");
    assert.deepEqual(calls, [], "nothing sent: the index is as it was");
    assert.equal(result.index?.files.length, MIRROR_FILES_MAX);
  });
});

describe("产出的哈希：经 openRegularFile 打开，FIFO 前不等、句柄关上", () => {
  let dir = "";
  afterEach(async () => {
    if (dir !== "") await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  test("产出的位置上是 FIFO（真的 mkfifo）：两秒内抛「读不出来」，不等写的那一头", { skip: NO_FIFO }, async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-hash-fifo-"));
    const fifo = join(dir, "report.md");
    makeFifo(fifo);
    try {
      const error = await within(2000, "hashing a FIFO", sha256OfFile(fifo).then(() => null, (cause: unknown) => cause));
      assert.equal((error as { code?: unknown } | null)?.code, "EINVAL");
    } finally {
      await releaseFifo(fifo);
    }
  });

  for (const [how, sizeOff] of [["传上去（一块传完）", 0], ["打开时大小与列出时不同（这一轮跳过）", 1]] as const) test(`上传一份产出 · ${how}：打开过它的句柄都关上`, async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-hash-fifo-"));
    const path = join(dir, "report.md");
    await writeFile(path, "# 报告\n");
    const size = Buffer.byteLength("# 报告\n") + sizeOff;
    const file: ReadableOutput = { id: "o1", name: "report.md", kind: "file", size, mtime: 1, by: null, path };
    const calls: string[] = [];
    const call = (async (cmd: string, args: Record<string, unknown>) => (calls.push(cmd), cmd === "mirror-file-put" ? { done: true } : { files: args["files"] })) as FilesSyncCall;
    const watched = watchOpens(path);
    try {
      await syncSessionFiles({ sessionId: "11111111-1111-4111-8111-111111111111", local: [file], cloud: undefined, call, budget: 1e9 });
      assert.deepEqual(calls.includes("mirror-file-put"), sizeOff === 0, JSON.stringify(calls));
      assert.ok(watched.handles.length >= 2, "hashed and uploaded");
      assert.equal(await watched.open(), 0);
    } finally {
      watched.restore();
    }
  });

  test("（注入的 open，各平台都跑）哈希一份普通文件：经 openRegularFile 打开、带「不等」、读完关上，哈希照旧", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-hash-fifo-"));
    const file = join(dir, "report.md");
    await writeFile(file, "# 报告\n");
    const watched = watchOpens(file);
    try {
      assert.equal(await sha256OfFile(file), createHash("sha256").update("# 报告\n").digest("hex"));
      assert.deepEqual(watched.flags, [READ_FLAGS]);
      assert.equal(await watched.open(), 0);
    } finally {
      watched.restore();
    }
  });
});
