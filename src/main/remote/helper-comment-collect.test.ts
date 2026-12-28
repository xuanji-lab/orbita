/**
 * 删副本之前评论先完整收回（真的助手，临时 HOME）：
 * - comment-collect 回的是整份 notes.jsonl 里这几条副本上的评论：不截在最新 300 条，也不截在最后 1 MB；
 * - 带 known 的删除：要删的评论里有客户端没收到的，一个字节都不删（comments-changed）；不带 known 的老客户端照老规矩删；
 * - 删到一半被杀（目录已改名进 .trash / meta 已删）再重来：经引用传的副本上的评论照样挪开，与没被打断时一样；
 * - 副本删掉之后才到的队友评论（包括锁外看时还在、进锁时刚被删的）：拒，不落进文件。
 */
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";

let root = "";
let home = "";
let helperPath = "";
let killerPath = "";

/** 照常跑助手，只在 KILL_AT 说的那一步做完之后立刻退出（模拟进程被杀：不收尾、不回话） */
const KILLER = String.raw`import os, sys
helper = sys.argv[1]
mode = os.environ.get("KILL_AT", "")
real_replace = os.replace
real_unlink = os.unlink
def replace(src, dst, *args, **kwargs):
    real_replace(src, dst, *args, **kwargs)
    if mode == "after-rename" and "/.trash/" in str(dst):
        os._exit(9)
def unlink(path, *args, **kwargs):
    real_unlink(path, *args, **kwargs)
    if mode == "after-meta" and str(path).endswith(".meta.json"):
        os._exit(9)
import fcntl
real_flock = fcntl.flock
def flock(fd, op):
    doomed = os.environ.get("DROP_BEFORE_LOCK", "")
    if mode == "drop-before-lock" and doomed and os.path.exists(doomed):
        real_unlink(doomed)
    return real_flock(fd, op)
os.replace = replace
os.unlink = unlink
fcntl.flock = flock
sys.argv = [helper, "--stdin"]
with open(helper, "r", encoding="utf-8") as handle:
    source = handle.read()
exec(compile(source, helper, "exec"), {"__name__": "__main__", "__file__": helper})
`;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-comment-collect-test-"));
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  killerPath = join(root, "killer.py");
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
  await writeFile(killerPath, KILLER, "utf8");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const ME = "aa".repeat(16);
const SAM = "bb".repeat(16);
const WS = "ws-0123456789ab";
const OTHER_WS = "ws-ba9876543210";
const LINK = "lk-0123456789abcdef";
const SID = "11111111-1111-4111-8111-111111111111";
const SID2 = "22222222-2222-4222-8222-222222222222";
const ANCHOR = { turn: 1, role: "user", text: "那一句", before: "", after: "" };

interface Reply {
  ok: boolean;
  data: Record<string, unknown>;
  error: string | null;
  code: number | null;
}

function runHelper(cmd: string, args: Record<string, unknown>, stdin = "", killAt = "", dropBeforeLock = ""): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const argv = killAt === "" ? [helperPath, "--stdin"] : [killerPath, helperPath];
    const child = spawn("python3", argv, { env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", HOME: home, KILL_AT: killAt, DROP_BEFORE_LOCK: dropBeforeLock } });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      const last = stdout.trim().split("\n").at(-1) ?? "";
      const parsed = (last === "" ? { ok: false } : JSON.parse(last)) as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } };
      resolve({ ok: parsed.ok, data: parsed.data ?? {}, error: parsed.error?.code ?? null, code });
    });
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n${stdin}`);
  });
}

const shared = (): string => join(home, ".orbita-shared");
const notesFile = (): string => join(shared(), "notes.jsonl");

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function setup(): Promise<void> {
  await rm(home, { recursive: true, force: true });
  await mkdir(shared(), { recursive: true });
  await writeFile(
    join(shared(), "people.json"),
    JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }, { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 }] }),
  );
  await writeFile(
    join(shared(), "workspaces.json"),
    JSON.stringify({
      workspaces: [
        { id: WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 },
        { id: OTHER_WS, dir: "/srv/other", name: "other", createdBy: { id: ME }, createdAt: 1 },
      ],
    }),
  );
  assert.equal((await runHelper("mirror-link", { linkId: LINK, cloudWorkspaceId: WS, identityId: ME, client: { name: "orbita", version: "0" } })).ok, true);
}

async function pushCopy(sid: string, referred = false): Promise<void> {
  const line = '{"n":1}\n';
  const item = {
    sessionId: sid,
    op: "append",
    expect: { generation: 0, bytes: 0 },
    length: Buffer.byteLength(line),
    sha256: sha(line),
    source: { bytes: 8, anchor: "0".repeat(64) },
    title: "t",
    createdAt: 5,
    ...(referred ? { referred: true } : {}),
  };
  assert.equal((await runHelper("mirror-push", { linkId: LINK, identityId: ME, running: [], items: [item] }, line)).ok, true);
}

let counter = 0;
function noteLine(fields: { about: string; ws?: string; link?: string | null; at: number; from?: string }): { id: string; line: string } {
  counter += 1;
  const id = counter.toString(16).padStart(16, "0");
  const link = fields.link === undefined ? LINK : fields.link;
  const record = {
    v: 1,
    kind: "note",
    id,
    ws: fields.ws ?? WS,
    from: fields.from ?? SAM,
    to: ME,
    text: `评论 ${String(counter)} ${"字".repeat(60)}`,
    about: fields.about,
    at: fields.at,
    anchor: ANCHOR,
    ...(link === null ? {} : { link }),
  };
  return { id, line: `${JSON.stringify(record)}\n` };
}

async function noteIdsOnFile(): Promise<string[]> {
  const text = await readFile(notesFile(), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { kind: string; id?: string })
    .filter((record) => record.kind === "note")
    .map((record) => record.id ?? "");
}

async function collect(sessionIds?: string[]): Promise<{ ids: string[]; referred: string[] }> {
  const reply = await runHelper("comment-collect", { linkId: LINK, identityId: ME, ...(sessionIds === undefined ? {} : { sessionIds }) });
  assert.equal(reply.ok, true, String(reply.error));
  const notes = reply.data["notes"] as { id: string }[];
  return { ids: notes.map((note) => note.id).sort(), referred: reply.data["referred"] as string[] };
}

describe("comment-collect：这几条副本上的全部评论，不截断", { skip: POSIX_ONLY }, () => {
  beforeEach(setup);

  test("一条老评论在最后 1 MB 之外、比全机最新的 300 条都旧：list 看不到它，collect 照样回它；也回超过 300 条的那一串", async () => {
    await pushCopy(SID);
    await pushCopy(SID2);
    const old = noteLine({ about: SID, at: 1 });
    const many = Array.from({ length: 305 }, (_, index) => noteLine({ about: SID2, at: 1000 + index }));
    const noise = Array.from({ length: 6000 }, (_, index) => noteLine({ about: SID, ws: OTHER_WS, link: null, at: 100_000 + index }));
    await writeFile(notesFile(), [old, ...many, ...noise].map((entry) => entry.line).join(""));
    const listed = await runHelper("list", { identityId: ME });
    const listedIds = ((listed.data["notes"] as { items: { id: string }[] }).items ?? []).map((note) => note.id);
    assert.equal(listedIds.includes(old.id), false, "快照里看不到它（复现：先截再按工作区过滤）");
    assert.deepEqual((await collect([SID])).ids, [old.id]);
    assert.deepEqual((await collect([SID2])).ids, many.map((entry) => entry.id).sort());
    assert.deepEqual((await collect()).ids, [old.id, ...many.map((entry) => entry.id)].sort());
  });

  test("撤回了的不回；别人的关联：refused；referred 列出经引用传的副本", async () => {
    await pushCopy(SID);
    await pushCopy(SID2, true);
    const kept = noteLine({ about: SID, at: 5 });
    const gone = noteLine({ about: SID, at: 6 });
    const quoted = noteLine({ about: SID2, at: 7 });
    const retract = `${JSON.stringify({ v: 1, kind: "retract", note: gone.id, by: SAM, at: 8 })}\n`;
    await writeFile(notesFile(), kept.line + gone.line + quoted.line + retract);
    assert.deepEqual(await collect([SID]), { ids: [kept.id], referred: [] });
    assert.deepEqual(await collect(), { ids: [kept.id, quoted.id].sort(), referred: [SID2] });
    assert.equal((await runHelper("comment-collect", { linkId: LINK, identityId: SAM })).error, "refused");
  });
});

describe("带 known 的删除：没收全就一个字节都不删", { skip: POSIX_ONLY }, () => {
  beforeEach(setup);

  test("mirror-remove：known 里少一条 → comments-changed，副本与评论都在；带全了 → 删", async () => {
    await pushCopy(SID);
    const first = noteLine({ about: SID, at: 5 });
    const late = noteLine({ about: SID, at: 6 });
    await writeFile(notesFile(), first.line + late.line);
    const refused = await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID], known: [first.id] });
    assert.equal(refused.error, "comments-changed");
    assert.deepEqual(await readdir(join(shared(), "mirrors", LINK, "sessions")).then((names) => names.some((name) => name.endsWith(".meta.json"))), true);
    assert.deepEqual((await noteIdsOnFile()).sort(), [first.id, late.id].sort());
    const removed = await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID], known: [first.id, late.id] });
    assert.equal(removed.ok, true);
    assert.deepEqual(await noteIdsOnFile(), []);
  });

  test("mirror-unlink：同样；关联目录不在了（上次删到一半）照样核对", async () => {
    await pushCopy(SID);
    const first = noteLine({ about: SID, at: 5 });
    await writeFile(notesFile(), first.line);
    assert.equal((await runHelper("mirror-unlink", { linkId: LINK, identityId: ME, known: [] })).error, "comments-changed");
    assert.ok((await readdir(join(shared(), "mirrors"))).includes(LINK));
    assert.deepEqual(await noteIdsOnFile(), [first.id]);
    assert.equal((await runHelper("mirror-unlink", { linkId: LINK, identityId: ME, known: [first.id] })).ok, true);
    assert.deepEqual(await noteIdsOnFile(), []);
    const orphan = noteLine({ about: SID, at: 9 });
    await appendFile(notesFile(), orphan.line);
    assert.equal((await runHelper("mirror-unlink", { linkId: LINK, identityId: ME, known: [] })).error, "comments-changed");
    assert.deepEqual(await noteIdsOnFile(), [orphan.id]);
  });

  test("经引用传的副本上的评论挪开、不算没收：known 不用带它", async () => {
    await pushCopy(SID2, true);
    const quoted = noteLine({ about: SID2, at: 7 });
    await writeFile(notesFile(), quoted.line);
    const removed = await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID2], known: [] });
    assert.equal(removed.ok, true);
    assert.deepEqual((removed.data["parked"] as { id: string }[]).map((note) => note.id), [quoted.id]);
  });

  test("老客户端（不带 known）：照老规矩直接删", async () => {
    await pushCopy(SID);
    await writeFile(notesFile(), noteLine({ about: SID, at: 5 }).line);
    assert.equal((await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID] })).ok, true);
    assert.deepEqual(await noteIdsOnFile(), []);
  });

  test("known 形状不对：invalid，什么都不删", async () => {
    await pushCopy(SID);
    await writeFile(notesFile(), noteLine({ about: SID, at: 5 }).line);
    assert.equal((await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID], known: ["nope"] })).error, "invalid");
    assert.equal((await noteIdsOnFile()).length, 1);
  });
});

describe("删到一半被杀再重来：与没被打断时一样", { skip: POSIX_ONLY }, () => {
  beforeEach(setup);

  async function parkedIds(): Promise<string[]> {
    const raw = await readFile(join(shared(), "parked-comments.json"), "utf8").catch(() => null);
    return raw === null ? [] : (JSON.parse(raw) as { notes: { id: string }[] }).notes.map((note) => note.id).sort();
  }

  test("mirror-unlink：目录改名进 .trash 之后被杀 → 重来：经引用副本上的评论在 parked 里、回执带着它", async () => {
    await pushCopy(SID2, true);
    const quoted = noteLine({ about: SID2, at: 7 });
    await writeFile(notesFile(), quoted.line);
    const killed = await runHelper("mirror-unlink", { linkId: LINK, identityId: ME }, "", "after-rename");
    assert.equal(killed.ok, false);
    const retried = await runHelper("mirror-unlink", { linkId: LINK, identityId: ME });
    assert.equal(retried.ok, true);
    assert.deepEqual(await parkedIds(), [quoted.id]);
    assert.deepEqual((retried.data["parked"] as { id: string }[]).map((note) => note.id), [quoted.id]);
    assert.deepEqual(await noteIdsOnFile(), []);
  });

  test("mirror-remove：meta 删了之后被杀 → 重来：同样挪开", async () => {
    await pushCopy(SID2, true);
    const quoted = noteLine({ about: SID2, at: 7 });
    await writeFile(notesFile(), quoted.line);
    const killed = await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID2] }, "", "after-meta");
    assert.equal(killed.ok, false);
    const retried = await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID2] });
    assert.equal(retried.ok, true);
    assert.deepEqual(await parkedIds(), [quoted.id]);
    assert.deepEqual((retried.data["parked"] as { id: string }[]).map((note) => note.id), [quoted.id]);
  });
});

describe("评论文件在却读不出：不当成没有评论，什么都不删", { skip: POSIX_ONLY }, () => {
  beforeEach(setup);

  const copyThere = async (sid: string): Promise<boolean> => (await readdir(join(shared(), "mirrors", LINK, "sessions"))).includes(`${sid}.meta.json`);

  test("notes.jsonl 在却打不开（这里是个同名目录）：collect 与带 known 的删除都回 unreadable-file，副本还在", async () => {
    await pushCopy(SID);
    await mkdir(notesFile());
    assert.equal((await runHelper("comment-collect", { linkId: LINK, identityId: ME, sessionIds: [SID] })).error, "unreadable-file");
    assert.equal((await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID], known: [] })).error, "unreadable-file");
    assert.equal((await runHelper("mirror-unlink", { linkId: LINK, identityId: ME, known: [] })).error, "unreadable-file");
    assert.equal(await copyThere(SID), true);
  });

  test("parked-comments.json 坏了：挪开经引用副本上的评论时回 unreadable-file，不拿空的盖掉它，副本与评论都在", async () => {
    await pushCopy(SID2, true);
    const quoted = noteLine({ about: SID2, at: 7 });
    await writeFile(notesFile(), quoted.line);
    const parked = join(shared(), "parked-comments.json");
    await writeFile(parked, '{"v": 1, "notes": [');
    assert.equal((await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID2], known: [] })).error, "unreadable-file");
    assert.equal((await runHelper("mirror-unlink", { linkId: LINK, identityId: ME, known: [] })).error, "unreadable-file");
    assert.equal(await readFile(parked, "utf8"), '{"v": 1, "notes": [');
    assert.deepEqual(await noteIdsOnFile(), [quoted.id]);
    assert.equal(await copyThere(SID2), true);
  });
});

describe("副本删掉之后才到的评论", { skip: POSIX_ONLY }, () => {
  beforeEach(setup);

  test("队友往已经删掉的副本上写：unaddressable，文件里不多一条", async () => {
    await pushCopy(SID);
    assert.equal((await runHelper("mirror-remove", { linkId: LINK, identityId: ME, sessionIds: [SID], known: [] })).ok, true);
    const late = await runHelper("comment-post", { identityId: SAM, workspaceId: WS, about: SID, link: LINK, text: "晚到的", anchor: ANCHOR });
    assert.equal(late.error, "unaddressable");
    assert.deepEqual(await noteIdsOnFile(), []);
  });

  test("锁外看时副本还在、拿到 notes.lock 时已被删（删副本持着同一把锁）：锁里再看一次，拒", async () => {
    await pushCopy(SID);
    const meta = join(shared(), "mirrors", LINK, "sessions", `${SID}.meta.json`);
    const raced = await runHelper("comment-post", { identityId: SAM, workspaceId: WS, about: SID, link: LINK, text: "赶上删的那一刻", anchor: ANCHOR }, "", "drop-before-lock", meta);
    assert.equal(raced.error, "unaddressable");
    assert.deepEqual(await noteIdsOnFile(), []);
  });
});
