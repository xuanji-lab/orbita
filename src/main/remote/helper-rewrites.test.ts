/**
 * 互联电脑上的助手：改写 ~/.orbita-shared 里的名单时，认不出的条目与顶层别的键原样写回；
 * 在却读不出（含指到不存在处的软链）的记录：拒、点名文件、原件不动，修好之后同一条命令照常。
 * HOME 恒为 TMPDIR 下新建的临时目录，直接调真的助手。
 */
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";
import { NO_PERMISSION_BITS, NO_SYMLINKS } from "../../shared/test-env.test-util.ts";

const ME = "aa".repeat(16);
const SAM = "bb".repeat(16);
const WS = "ws-0123456789ab";
const LINK = "lk-0123456789abcdef";
const COPY = "11111111-1111-4111-8111-111111111111";
const OTHER_COPY = "22222222-2222-4222-8222-222222222222";
const PARENT = "44444444-4444-4444-8444-444444444444";
const SUB = "55555555-5555-4555-8555-555555555555";
const ANCHOR = { turn: 1, role: "assistant", text: "x", before: "", after: "" };
const SKIP = POSIX_ONLY || NO_SYMLINKS;

interface Reply {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

let root = "";
let home = "";
let ws = "";
const roots: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(realpathSync(tmpdir()), "orbita-rewrites-"));
  roots.push(root);
  home = join(root, "home");
  ws = join(home, "ws");
  await mkdir(ws, { recursive: true });
  await mkdir(shared(), { recursive: true });
  await writeFile(join(root, "helper.py"), HELPER_SOURCE, "utf8");
  await writeJson(join(shared(), "people.json"), {
    people: [
      { id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1, manager: true },
      { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 },
    ],
  });
  await writeJson(join(shared(), "workspaces.json"), { workspaces: [{ id: WS, dir: ws, name: "ws", createdBy: { id: ME }, createdAt: 1 }] });
});

after(async () => {
  for (const each of roots) {
    await chmod(join(each, "home", ".orbita-shared", "mirrors", LINK, "sessions"), 0o700).catch(() => undefined);
    await rm(each, { recursive: true, force: true });
  }
});

const shared = (): string => join(home, ".orbita-shared");

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value), "utf8");
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

function spawnJson<T>(argv: string[], stdin: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", argv, { env: { PATH: "/usr/bin:/bin", HOME: home } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve(JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as T);
      } catch {
        reject(new Error(`no JSON: ${stdout} ${stderr}`));
      }
    });
    child.stdin.end(stdin);
  });
}

function run(cmd: string, args: Record<string, unknown>, body = ""): Promise<Reply> {
  return spawnJson<Reply>([join(root, "helper.py"), "--stdin"], `${JSON.stringify({ cmd, args })}\n${body}`);
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data ?? {};
}

function failed(reply: Reply, code: string, file: RegExp): void {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, code, JSON.stringify(reply));
  assert.match(reply.error?.message ?? "", file, JSON.stringify(reply));
}

/** 原样留着：每一项都还在，逐字节同写进去时 */
function keptAll(now: unknown[], wanted: unknown[], why: string): void {
  for (const each of wanted) assert.ok(now.some((one) => JSON.stringify(one) === JSON.stringify(each)), `${why}: ${JSON.stringify(each)} is gone`);
}

const IN_PROCESS_OFFER = String.raw`import json, os, sys
ns = {"__name__": "orbita_helper", "__file__": sys.argv[1]}
with open(sys.argv[1], "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), sys.argv[1], "exec"), ns)
offer = ns["sub_offer"](os.path.expanduser("~"), sys.argv[2], [])
print(json.dumps({"earlier": offer["earlier"], "earlierUnreadable": offer.get("earlierUnreadable") is True}))
`;

async function subOffer(parent: string): Promise<{ earlier: { sessionId: string }[]; earlierUnreadable: boolean }> {
  await writeFile(join(root, "offer.py"), IN_PROCESS_OFFER, "utf8");
  return spawnJson([join(root, "offer.py"), join(root, "helper.py"), parent], "");
}

async function parentSession(): Promise<string> {
  const dir = join(shared(), "agent", PARENT);
  await mkdir(dir, { recursive: true });
  await writeJson(join(dir, "session.json"), { sessionId: PARENT, dir: ws, title: "发起会话", createdAt: 1, by: { id: ME } });
  await writeFile(join(dir, "log.jsonl"), `${JSON.stringify({ orbita: "session-jsonl", version: 1 })}\n`, "utf8");
  await writeJson(join(shared(), "owners.json"), { owners: [{ sessionId: PARENT, id: ME, at: 1 }] });
  return join(dir, "subs.json");
}

describe("subs.json：认不出的条目与顶层键写回后还在", { skip: POSIX_ONLY }, () => {
  test("一条认得的 + 不认得的智能体 + 缺 turnId + 缺 sessionId + 不是对象 + 顶层 v / future：开下一轮记 reported 之后一个不少", async () => {
    const subsJson = await parentSession();
    const known = { sessionId: SUB, agent: "claude-code", title: "子会话", at: 1, turnId: "aaaaaaaaaaaa", future: { kept: 1 } };
    const odd: unknown[] = [
      { sessionId: "66666666-6666-4666-8666-666666666666", agent: "codex", title: "别的智能体", at: 2, turnId: "bbbbbbbbbbbb" },
      { sessionId: "77777777-7777-4777-8777-777777777777", agent: "claude-code", title: "缺 turnId", at: 3 },
      { agent: "claude-code", title: "缺 sessionId", at: 4, turnId: "cccccccccccc" },
      "一个字符串",
      7,
    ];
    await writeJson(subsJson, { v: 2, subs: [known, ...odd], future: ["顶层"] });
    const offer = await subOffer(PARENT);
    assert.deepEqual(offer.earlier.map((each) => each.sessionId), [SUB]);
    const now = await readJson(subsJson);
    assert.equal(now["v"], 2);
    assert.deepEqual(now["future"], ["顶层"]);
    const subs = now["subs"] as Record<string, unknown>[];
    keptAll(subs, odd, "subs.json");
    const mine = subs.find((each) => each["sessionId"] === SUB);
    assert.equal(mine?.["reported"], "aaaaaaaaaaaa", "the change itself was written");
    assert.deepEqual(mine?.["future"], { kept: 1 });
  });
});

describe("parked-comments.json：认不出的条目、条目里认不出的键与顶层键写回后还在", { skip: POSIX_ONLY }, () => {
  test("放回一条（comment-restore）之后：另一条挪开的评论连同它的 future 键、坏条目、顶层 extra 原样", async () => {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    const sessions = join(shared(), "mirrors", LINK, "sessions");
    await writeJson(join(sessions, `${COPY}.meta.json`), { sessionId: COPY, generation: 1, bytes: 0, title: "副本", referred: true });
    const now = Date.now();
    const note = (id: string, about: string, extra: Record<string, unknown> = {}) => ({
      id, ws: WS, from: SAM, to: ME, text: "看看", about, at: 1, state: "open", doneBy: null, doneAt: null, anchor: ANCHOR, link: LINK, owner: ME, parkedAt: now, ...extra,
    });
    const back = note("0123456789abcdef", COPY);
    const stays = note("1123456789abcdef", OTHER_COPY, { future: "新字段" });
    const odd: unknown[] = [{ id: "not-a-note", owner: ME }, "一个字符串", null];
    const path = join(shared(), "parked-comments.json");
    await writeJson(path, { v: 1, notes: [back, stays, ...odd], extra: { kept: true } });
    assert.equal(ok(await run("comment-restore", { identityId: ME, linkId: LINK, sessionIds: [COPY] }))["restored"], 1);
    const after = await readJson(path);
    assert.deepEqual(after["extra"], { kept: true });
    const notes = after["notes"] as (Record<string, unknown> | null)[];
    keptAll(notes, [stays, ...odd], "parked-comments.json");
    assert.ok(!notes.some((each) => each?.["id"] === back.id), "the restored one left the file");
  });
});

describe("workspaces.json 里目录重复、list 不列的那一条：按 id 也找不到", { skip: POSIX_ONLY }, () => {
  test("attach / detach / 按 id remove 那条重复的都回 not-found，什么都不改；按目录 remove 连它一起拿掉", async () => {
    const extra = join(home, "extra");
    await mkdir(extra, { recursive: true });
    const duplicate = { id: "ws-eeeeeeeeeeee", dir: ws, name: "重复的目录" };
    const path = join(shared(), "workspaces.json");
    await writeJson(path, { workspaces: [{ id: WS, dir: ws, name: "ws", createdBy: { id: ME }, createdAt: 1 }, duplicate] });
    const listed = ok(await run("list", { identityId: ME }));
    assert.deepEqual((listed["workspaces"] as { id: string }[]).map((each) => each.id), [WS]);
    const before = await readFile(path, "utf8");
    failed(await run("workspace-attach", { identityId: ME, workspaceId: duplicate.id, dir: extra }), "not-found", /workspace/);
    failed(await run("workspace-detach", { identityId: ME, workspaceId: duplicate.id, dir: extra }), "not-found", /workspace/);
    failed(await run("workspace-remove", { identityId: ME, id: duplicate.id }), "not-found", /registry/);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), JSON.parse(before));
    ok(await run("workspace-remove", { identityId: ME, dir: ws }));
    assert.deepEqual((await readJson(path))["workspaces"], []);
  });
});

describe("agent/ 列不出：list 照样成功，但说出来（subsUnreadable）；修好之后不再带", { skip: POSIX_ONLY }, () => {
  test("一个文件占着 agent/ 的名字 → subsUnreadable 含 agent/ → 换回文件夹 → 不带", async () => {
    await writeFile(join(shared(), "agent"), "not a folder");
    assert.deepEqual(ok(await run("list", { identityId: ME }))["subsUnreadable"], ["agent/"]);
    await rm(join(shared(), "agent"));
    await parentSession();
    assert.equal("subsUnreadable" in ok(await run("list", { identityId: ME })), false);
  });
});

describe("lines.json / route.json / sign-ins.json：改写留着认不出的，读不出的不盖掉", { skip: POSIX_ONLY }, () => {
  const route = { kind: "direct", address: "alex@host-a" };

  test("line-add：lines.json 里认不出的条目、条目里的新字段、顶层键都还在；lines.json 坏了就拒，原件不动；修好再加照常", async () => {
    await writeJson(join(shared(), "route.json"), { route: { ...route, setBy: ME, updatedAt: 1 }, future: 1 });
    const known = { kind: "direct", address: "alex@host-b", addedBy: ME, addedAt: 1, future: "新字段" };
    const odd: unknown[] = [{ kind: "carrier-pigeon", address: "x" }, "一个字符串"];
    const linesJson = join(shared(), "lines.json");
    await writeJson(linesJson, { lines: [known, ...odd], v: 3 });
    ok(await run("line-add", { identityId: ME, line: { kind: "direct", address: "alex@host-c" } }));
    const now = await readJson(linesJson);
    assert.equal(now["v"], 3);
    keptAll(now["lines"] as unknown[], [known, ...odd], "lines.json");
    assert.equal((await readJson(join(shared(), "route.json")))["future"], 1);
    await writeFile(linesJson, '{"lines": [');
    failed(await run("line-add", { identityId: ME, line: { kind: "direct", address: "alex@host-d" } }), "unreadable-file", /lines\.json/);
    assert.equal(await readFile(linesJson, "utf8"), '{"lines": [');
    await writeJson(linesJson, { lines: [known] });
    ok(await run("line-add", { identityId: ME, line: { kind: "direct", address: "alex@host-d" } }));
  });

  test("line-remove 换第一条：route.json 里别的顶层键还在，lines.json 里认不出的还在", async () => {
    await writeJson(join(shared(), "route.json"), { route: { ...route, setBy: ME, updatedAt: 1 }, future: 1 });
    const odd = { kind: "carrier-pigeon", address: "x" };
    await writeJson(join(shared(), "lines.json"), { lines: [{ kind: "direct", address: "alex@host-b", addedBy: ME, addedAt: 1 }, odd] });
    ok(await run("line-remove", { identityId: ME, address: "alex@host-a" }));
    const first = await readJson(join(shared(), "route.json"));
    assert.equal((first["route"] as { address: string }).address, "alex@host-b");
    assert.equal(first["future"], 1);
    assert.deepEqual((await readJson(join(shared(), "lines.json")))["lines"], [odd]);
  });

  test("route.json 在却读不出：line-add 拒（点名 route.json），不拿新线路盖掉它", async () => {
    await writeFile(join(shared(), "route.json"), "{");
    failed(await run("line-add", { identityId: ME, line: route }), "unreadable-file", /route\.json/);
    assert.equal(await readFile(join(shared(), "route.json"), "utf8"), "{");
  });

  test("sign-in-start：sign-ins.json 里认不出的智能体与顶层键还在；坏了就拒、原件不动", async () => {
    const path = join(shared(), "sign-ins.json");
    await writeJson(path, { records: { "future-agent": { personId: SAM, at: 1 } }, pending: {}, v: 9 });
    ok(await run("sign-in-start", { identityId: ME, agent: "claude-code" }));
    const now = await readJson(path);
    assert.equal(now["v"], 9);
    assert.deepEqual((now["records"] as Record<string, unknown>)["future-agent"], { personId: SAM, at: 1 });
    assert.ok("claude-code" in (now["pending"] as Record<string, unknown>));
    await writeFile(path, "{");
    failed(await run("sign-in-start", { identityId: ME, agent: "claude-code" }), "unreadable-file", /sign-ins\.json/);
    assert.equal(await readFile(path, "utf8"), "{");
  });
});

/** 一条关联，上面一条被引用的副本、副本上 Sam 写的一条评论 */
async function linkWithComment(): Promise<string> {
  ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
  await writeJson(join(shared(), "mirrors", LINK, "sessions", `${COPY}.meta.json`), { sessionId: COPY, generation: 1, bytes: 0, title: "副本", referred: true });
  ok(await run("comment-post", { identityId: SAM, workspaceId: WS, about: COPY, link: LINK, text: "这里看看", anchor: ANCHOR }));
  return join(shared(), "mirrors", LINK);
}

async function noteIds(): Promise<string[]> {
  const collected = ok(await run("comment-collect", { identityId: ME, linkId: LINK }));
  return (collected["notes"] as { id: string }[]).map((each) => each.id);
}

describe("坏了 → 拒并点名 → 修好 → 同一条命令照常（指到不存在处的软链算在却读不出）", { skip: SKIP }, () => {
  test("link.json 是悬空软链：停止共享拒（unreadable、点名 link.json），关联目录与软链都在；换成读得出的文件后照常删", async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    const linkJson = join(directory, "link.json");
    const saved = await readFile(linkJson, "utf8");
    await rm(linkJson);
    await symlink(join(home, "nowhere", "link.json"), linkJson);
    failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }), "unreadable", /link\.json/);
    failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }), "unreadable", /link\.json/);
    assert.ok(await exists(join(directory, "sessions", `${COPY}.meta.json`)), "the copy stays (second call too)");
    assert.ok((await lstat(linkJson)).isSymbolicLink());
    await rm(linkJson);
    await writeFile(linkJson, saved);
    ok(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }));
    assert.ok(!(await exists(directory)));
  });

  test("notes.jsonl 是悬空软链：收评论与停止共享都拒（点名 notes.jsonl），副本在；修好后照常", async () => {
    const directory = await linkWithComment();
    const notes = join(shared(), "notes.jsonl");
    const saved = await readFile(notes, "utf8");
    await rm(notes);
    await symlink(join(home, "nowhere", "notes.jsonl"), notes);
    failed(await run("comment-collect", { identityId: ME, linkId: LINK }), "unreadable-file", /notes\.jsonl/);
    failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: [] }), "unreadable-file", /notes\.jsonl/);
    assert.ok(await exists(join(directory, "sessions", `${COPY}.meta.json`)));
    await rm(notes);
    await writeFile(notes, saved);
    const ids = await noteIds();
    assert.equal(ids.length, 1);
    ok(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }));
  });

  test("parked-comments.json 骨架不对（notes 不是列表）、再换成悬空软链：停止共享都拒（点名），评论与副本不动；修好后照常", async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    const path = join(shared(), "parked-comments.json");
    await writeJson(path, { v: 1, notes: "坏了" });
    failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }), "unreadable", /parked-comments\.json/);
    assert.deepEqual(await readJson(path), { v: 1, notes: "坏了" });
    await rm(path);
    await symlink(join(home, "nowhere", "parked.json"), path);
    failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }), "unreadable", /parked-comments\.json/);
    assert.ok(await exists(join(directory, "sessions", `${COPY}.meta.json`)));
    assert.equal(await readlink(path), join(home, "nowhere", "parked.json"));
    await rm(path);
    const parked = (ok(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }))["parked"] as { id: string }[]).map((each) => each.id);
    assert.deepEqual(parked, ids, "the comment on the referred copy is parked for its owner");
    assert.ok(!(await exists(directory)));
  });

  test("subs.json 是悬空软链：删发起会话拒（点名 agent/<id>/subs.json）、开下一轮说读不出；修好后照常删", async () => {
    const subsJson = await parentSession();
    await symlink(join(home, "nowhere", "subs.json"), subsJson);
    failed(await run("session-delete", { identityId: ME, sessionId: PARENT }), "unreadable-file", new RegExp(`agent/${PARENT}/subs\\.json`));
    assert.equal((await subOffer(PARENT)).earlierUnreadable, true);
    assert.ok(await exists(join(shared(), "agent", PARENT, "log.jsonl")));
    await rm(subsJson);
    await writeJson(subsJson, { subs: [] });
    ok(await run("session-delete", { identityId: ME, sessionId: PARENT }));
    assert.ok(!(await exists(join(shared(), "agent", PARENT))));
  });

  test("people.json 是悬空软链：起名、团队都拒（点名 people.json），软链不被一份新名册盖掉；修好后照常", async () => {
    const path = join(shared(), "people.json");
    const saved = await readFile(path, "utf8");
    await rm(path);
    await symlink(join(home, "nowhere", "people.json"), path);
    failed(await run("name-set", { identityId: SAM, name: "Sam" }), "unreadable-file", /people\.json/);
    failed(await run("team-get", { identityId: ME, seedName: "lab" }), "unreadable-file", /people\.json/);
    assert.ok((await lstat(path)).isSymbolicLink());
    await rm(path);
    await writeFile(path, saved);
    ok(await run("team-get", { identityId: ME, seedName: "lab" }));
  });

  test("workspaces.json 是悬空软链：登记工作区拒（点名），软链不被盖掉", async () => {
    const path = join(shared(), "workspaces.json");
    await rm(path);
    await symlink(join(home, "nowhere", "workspaces.json"), path);
    failed(await run("workspace-add", { identityId: ME, dir: ws, name: "ws" }), "unreadable-file", /workspaces\.json/);
    assert.ok((await lstat(path)).isSymbolicLink());
  });

  test("team.json 是悬空软链：team-get 拒（点名 team.json），不另起一个团队盖掉它", async () => {
    const path = join(shared(), "team.json");
    await symlink(join(home, "nowhere", "team.json"), path);
    failed(await run("team-get", { identityId: ME, seedName: "lab" }), "unreadable-file", /team\.json/);
    assert.ok((await lstat(path)).isSymbolicLink());
  });
});

const IN_PROCESS_SUB_START = String.raw`import json, os, sys
ns = {"__name__": "orbita_helper", "__file__": sys.argv[1]}
with open(sys.argv[1], "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), sys.argv[1], "exec"), ns)
ns["live_turn"] = lambda home, parent: {"turnId": "eeeeeeeeeeee"}
ns["parent_turn_goes_on"] = lambda home, parent, before: True
ns["login_dir_state"] = lambda path, now: {"state": "ok"}
ns["cmd_start"] = lambda args: {"started": True, "turnId": "dddddddddddd"}
try:
    print(json.dumps({"ok": True, "data": ns["cmd_sub_start"]({"parentId": sys.argv[2], "agent": "claude-code", "task": "看一下"})}))
except ns["HelperError"] as error:
    print(json.dumps({"ok": False, "error": {"code": error.code, "message": error.message}}))
`;

describe("subs.json：开子会话（sub-start）之后，缺 sessionId 的条目等认不出的还在", { skip: POSIX_ONLY }, () => {
  test("起子会话的那一步（cmd_start 换成回 started 的假的，不起进程）：新条目写进去，缺 sessionId / 不认得的智能体 / 不是对象的原样", async () => {
    const subsJson = await parentSession();
    const odd: unknown[] = [
      { agent: "claude-code", title: "缺 sessionId", at: 4, turnId: "cccccccccccc" },
      { sessionId: "66666666-6666-4666-8666-666666666666", agent: "codex", title: "别的智能体", at: 2, turnId: "bbbbbbbbbbbb" },
      "一个字符串",
    ];
    await writeJson(subsJson, { subs: odd, future: 1 });
    await writeFile(join(root, "sub-start.py"), IN_PROCESS_SUB_START, "utf8");
    const reply = await spawnJson<Reply>([join(root, "sub-start.py"), join(root, "helper.py"), PARENT], "");
    const started = ok(reply);
    const now = await readJson(subsJson);
    assert.equal(now["future"], 1);
    const subs = now["subs"] as Record<string, unknown>[];
    keptAll(subs, odd, "subs.json");
    assert.ok(subs.some((each) => each["sessionId"] === started["sessionId"] && each["turnId"] === "dddddddddddd"), JSON.stringify(subs));
  });
});

describe("route.json：route-set 与第一条 line-add 留着别的顶层键", { skip: POSIX_ONLY }, () => {
  test("route-set 换线路：future / v 还在", async () => {
    await writeJson(join(shared(), "route.json"), { route: { kind: "direct", address: "alex@host-a", setBy: ME, updatedAt: 1 }, future: { kept: 1 }, v: 4 });
    ok(await run("route-set", { identityId: ME, route: { kind: "direct", address: "alex@host-z" } }));
    const now = await readJson(join(shared(), "route.json"));
    assert.equal((now["route"] as { address: string }).address, "alex@host-z");
    assert.deepEqual(now["future"], { kept: 1 });
    assert.equal(now["v"], 4);
  });

  test("还没有线路、route.json 里只有别的顶层键：line-add 写成第一条，那些键还在", async () => {
    await writeJson(join(shared(), "route.json"), { future: { kept: 1 }, v: 4 });
    ok(await run("line-add", { identityId: ME, line: { kind: "direct", address: "alex@host-c" } }));
    const now = await readJson(join(shared(), "route.json"));
    assert.equal((now["route"] as { address: string }).address, "alex@host-c");
    assert.deepEqual(now["future"], { kept: 1 });
    assert.equal(now["v"], 4);
    assert.equal(await exists(join(shared(), "lines.json")), false, "the first line lives in route.json only");
  });
});

const IN_PROCESS_REWRITE_PARKED = String.raw`import json, os, sys
ns = {"__name__": "orbita_helper", "__file__": sys.argv[1]}
with open(sys.argv[1], "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), sys.argv[1], "exec"), ns)
try:
    ns["rewrite_parked"](os.path.expanduser("~"), set(), [])
    print(json.dumps({"ok": True}))
except ns["HelperError"] as error:
    print(json.dumps({"ok": False, "error": {"code": error.code, "message": error.message}}))
`;

describe("parked-comments.json 的 v 不是 1：停止共享与改写都拒，字节不动", { skip: POSIX_ONLY }, () => {
  test("v: 2：mirror-unlink 拒（unreadable、点名），rewrite_parked 拒，文件逐字节同前；换回 v: 1 后停止共享照常", async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    const path = join(shared(), "parked-comments.json");
    const bytes = JSON.stringify({ v: 2, notes: [{ id: "0123456789abcdef", future: true }], extra: 1 });
    await writeFile(path, bytes, "utf8");
    failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }), "unreadable", /parked-comments\.json/);
    assert.equal(await readFile(path, "utf8"), bytes);
    assert.ok(await exists(join(directory, "sessions", `${COPY}.meta.json`)));
    await writeFile(join(root, "rewrite-parked.py"), IN_PROCESS_REWRITE_PARKED, "utf8");
    failed(await spawnJson<Reply>([join(root, "rewrite-parked.py"), join(root, "helper.py")], ""), "unreadable", /parked-comments\.json/);
    assert.equal(await readFile(path, "utf8"), bytes);
    await writeJson(path, { v: 1, notes: [] });
    ok(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }));
  });

  test("v: 2 里有一条能放回的：comment-restore 拒（unreadable、点名），文件逐字节同前，评论日志里没多出一条", async () => {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    await writeJson(join(shared(), "mirrors", LINK, "sessions", `${COPY}.meta.json`), { sessionId: COPY, generation: 1, bytes: 0, title: "副本", referred: true });
    const note = {
      id: "0123456789abcdef", ws: WS, from: SAM, to: ME, text: "看看", about: COPY, at: 1, state: "open", doneBy: null, doneAt: null,
      anchor: ANCHOR, link: LINK, owner: ME, parkedAt: Date.now(),
    };
    const path = join(shared(), "parked-comments.json");
    const bytes = JSON.stringify({ v: 2, notes: [note] });
    await writeFile(path, bytes, "utf8");
    failed(await run("comment-restore", { identityId: ME, linkId: LINK, sessionIds: [COPY] }), "unreadable", /parked-comments\.json/);
    assert.equal(await readFile(path, "utf8"), bytes);
    assert.equal(await exists(join(shared(), "notes.jsonl")), false, "nothing was restored into the comment log");
  });
});

describe("comment-restore：parked-comments.json 坏了不答「放回 0 条」", { skip: POSIX_ONLY }, () => {
  test("解不开 → 拒（unreadable、点名），原件不动 → 修好 → 同一条命令放回 1 条", async () => {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    await writeJson(join(shared(), "mirrors", LINK, "sessions", `${COPY}.meta.json`), { sessionId: COPY, generation: 1, bytes: 0, title: "副本", referred: true });
    const path = join(shared(), "parked-comments.json");
    await writeFile(path, '{"v": 1, "notes": [', "utf8");
    const args = { identityId: ME, linkId: LINK, sessionIds: [COPY] };
    failed(await run("comment-restore", args), "unreadable", /parked-comments\.json/);
    assert.equal(await readFile(path, "utf8"), '{"v": 1, "notes": [');
    const note = {
      id: "0123456789abcdef", ws: WS, from: SAM, to: ME, text: "看看", about: COPY, at: 1, state: "open", doneBy: null, doneAt: null,
      anchor: ANCHOR, link: LINK, owner: ME, parkedAt: Date.now(),
    };
    await writeJson(path, { v: 1, notes: [note] });
    assert.equal(ok(await run("comment-restore", args))["restored"], 1);
  });
});

describe("link.json 在却读不出（悬空软链）：用到它的命令都说坏了、点名，不说没有这条关联", { skip: SKIP }, () => {
  test("mirror-push / mirror-files-set / mirror-file-put / comment-import / comment-restore / comment-post：unreadable 点名 link.json，软链不动；修好后照常", async () => {
    const directory = await linkWithComment();
    const linkJson = join(directory, "link.json");
    const saved = await readFile(linkJson, "utf8");
    await rm(linkJson);
    await symlink(join(home, "nowhere", "link.json"), linkJson);
    const chunk = Buffer.from("hi");
    const digest = createHash("sha256").update(chunk).digest("hex");
    const calls: [string, Record<string, unknown>, string?][] = [
      ["mirror-push", { identityId: ME, linkId: LINK, items: [], running: [] }],
      ["mirror-files-set", { identityId: ME, linkId: LINK, sessionId: COPY, files: [] }],
      ["mirror-file-put", { identityId: ME, linkId: LINK, sessionId: COPY, sha256: digest, size: 2, offset: 0, chunkSha256: digest }, chunk.toString("base64")],
      ["comment-import", { identityId: ME, linkId: LINK, entries: [] }],
      ["comment-restore", { identityId: ME, linkId: LINK, sessionIds: [COPY] }],
      ["comment-post", { identityId: SAM, workspaceId: WS, about: COPY, link: LINK, text: "再看看", anchor: ANCHOR }],
    ];
    for (const [cmd, args, body] of calls) failed(await run(cmd, args, body), "unreadable", new RegExp(`mirrors/${LINK}/link\\.json`));
    assert.ok((await lstat(linkJson)).isSymbolicLink());
    await rm(linkJson);
    await writeFile(linkJson, saved);
    for (const [cmd, args, body] of calls) ok(await run(cmd, args, body));
  });
});

describe("agent-start：session.json 在却读不出", { skip: POSIX_ONLY }, () => {
  const SID = "88888888-8888-4888-8888-888888888888";
  const start = (): Promise<Reply> =>
    run("agent-start", {
      identityId: ME,
      dir: ws,
      sessionId: SID,
      prompt: "x",
      runner: "orbita-runner-v1-linux-x64-0123456789abcdef",
      provider: { id: "canned", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", models: [] },
      label: { name: "我的服务", kind: "openai" },
      modelId: "canned-model",
      thinkingLevel: "off",
    });

  test("解不开、再加上 runs/<id> 在：都拒（unreadable-file、点名 agent/<id>/session.json），什么都不写；修好后过了这一关（这台没装执行器：no-runner）", async () => {
    const dir = join(shared(), "agent", SID);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "session.json"), "{", "utf8");
    failed(await start(), "unreadable-file", new RegExp(`agent/${SID}/session\\.json`));
    assert.equal(await readFile(join(dir, "session.json"), "utf8"), "{");
    assert.equal(await exists(join(shared(), "runs", SID)), false);
    assert.equal(await exists(join(dir, "log.jsonl")), false);
    await mkdir(join(shared(), "runs", SID), { recursive: true });
    failed(await start(), "unreadable-file", new RegExp(`agent/${SID}/session\\.json`));
    assert.equal(await readFile(join(dir, "session.json"), "utf8"), "{");
    await writeJson(join(dir, "session.json"), { sessionId: SID, dir: ws, title: "t", createdAt: 1, by: { id: ME } });
    failed(await start(), "no-runner", /runner/);
  });
});

describe("追加、新建一份记录时那里是指到不存在处的软链：拒、点名，不经它在别处另起一份", { skip: SKIP }, () => {
  test("notes.jsonl：comment-post 拒（unreadable-file、点名），软链目标没被建出来；修好后同一条命令照常、旧评论还在", async () => {
    await linkWithComment();
    const notes = join(shared(), "notes.jsonl");
    const saved = await readFile(notes, "utf8");
    const target = join(home, "nowhere", "notes.jsonl");
    await mkdir(join(home, "nowhere"), { recursive: true });
    await rm(notes);
    await symlink(target, notes);
    const args = { identityId: SAM, workspaceId: WS, about: COPY, link: LINK, text: "第二条", anchor: ANCHOR };
    failed(await run("comment-post", args), "unreadable-file", /notes\.jsonl/);
    assert.equal(await exists(target), false, "nothing was written through the link");
    assert.ok((await lstat(notes)).isSymbolicLink());
    await rm(notes);
    await writeFile(notes, saved);
    ok(await run("comment-post", args));
    assert.equal((await noteIds()).length, 2, "the old comment and the new one are in one log");
  });

  test("镜像副本的日志：第二次追加时它是悬空软链，mirror-push 拒（unreadable、点名那份日志），软链目标没被建出来；放回后照常追加", async () => {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    const sha = (data: string): string => createHash("sha256").update(data).digest("hex");
    const item = (data: string, expect: { generation: number; bytes: number }): Record<string, unknown> => ({
      sessionId: COPY, op: "append", expect, length: Buffer.byteLength(data), sha256: sha(data), source: { bytes: 100, anchor: "0".repeat(64) }, title: "副本", createdAt: 5,
    });
    const first = '{"type":"user"}\n';
    const pushed = ok(await run("mirror-push", { identityId: ME, linkId: LINK, running: [], items: [item(first, { generation: 0, bytes: 0 })] }, first));
    const generation = ((pushed["results"] as { meta: { generation: number } }[])[0]?.meta.generation) ?? 0;
    const log = join(shared(), "mirrors", LINK, "sessions", `${COPY}.g${String(generation)}.jsonl`);
    const saved = await readFile(log, "utf8");
    const target = join(home, "nowhere", "copy.jsonl");
    await mkdir(join(home, "nowhere"), { recursive: true });
    await rm(log);
    await symlink(target, log);
    const second = '{"type":"assistant"}\n';
    const args = { identityId: ME, linkId: LINK, running: [], items: [item(second, { generation, bytes: Buffer.byteLength(first) })] };
    failed(await run("mirror-push", args, second), "unreadable", new RegExp(`mirrors/${LINK}/sessions/${COPY}\\.g${String(generation)}\\.jsonl`));
    assert.equal(await exists(target), false);
    await rm(log);
    await writeFile(log, saved);
    ok(await run("mirror-push", args, second));
    assert.equal(await readFile(log, "utf8"), first + second);
  });

  test("镜像副本的暂存（.part）：那里是悬空软链，两次 stage 都拒（unreadable、点名那份 .part），软链目标没被建出来；挪开后照常暂存、提交成新的一代", async () => {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    const sha = (data: string): string => createHash("sha256").update(data).digest("hex");
    const source = { bytes: 100, anchor: "0".repeat(64) };
    const first = '{"type":"user"}\n';
    const pushed = ok(await run("mirror-push", { identityId: ME, linkId: LINK, running: [], items: [{ sessionId: COPY, op: "append", expect: { generation: 0, bytes: 0 }, length: Buffer.byteLength(first), sha256: sha(first), source, title: "副本", createdAt: 5 }] }, first));
    const generation = ((pushed["results"] as { meta: { generation: number } }[])[0]?.meta.generation) ?? 0;
    const part = join(shared(), "mirrors", LINK, "sessions", `${COPY}.part`);
    const target = join(home, "nowhere", "copy.part");
    await mkdir(join(home, "nowhere"), { recursive: true });
    await symlink(target, part);
    const whole = '{"type":"user"}\n{"type":"assistant"}\n';
    const stage = { identityId: ME, linkId: LINK, running: [], items: [{ sessionId: COPY, op: "stage", expect: { generation, partBytes: 0 }, length: Buffer.byteLength(whole), sha256: sha(whole) }] };
    const named = new RegExp(`mirrors/${LINK}/sessions/${COPY}\\.part`);
    failed(await run("mirror-push", stage, whole), "unreadable", named);
    failed(await run("mirror-push", stage, whole), "unreadable", named);
    assert.equal(await exists(target), false, "nothing was written through the link");
    assert.ok((await lstat(part)).isSymbolicLink());
    await rm(part);
    const staged = ok(await run("mirror-push", stage, whole));
    assert.equal((staged["results"] as { partBytes: number }[])[0]?.partBytes, Buffer.byteLength(whole));
    const committed = ok(await run("mirror-push", { identityId: ME, linkId: LINK, running: [], items: [{ sessionId: COPY, op: "commit", expect: { generation, partBytes: Buffer.byteLength(whole) }, length: 0, sha256: sha(""), source, title: "副本", createdAt: 5 }] }, ""));
    const next = ((committed["results"] as { meta: { generation: number } }[])[0]?.meta.generation) ?? 0;
    assert.equal(await readFile(join(shared(), "mirrors", LINK, "sessions", `${COPY}.g${String(next)}.jsonl`), "utf8"), whole);
  });
});

describe("停止共享：副本的 sessions/ 列不出时不当成没有副本", { skip: POSIX_ONLY || NO_PERMISSION_BITS }, () => {
  test("sessions/ 是 0000：mirror-unlink 拒（unreadable、点名 sessions），关联目录与评论都在；改回 0700 后同一条命令照常、被引用副本上的评论挪开回给主人", async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    const sessions = join(directory, "sessions");
    await chmod(sessions, 0o000);
    failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }), "unreadable", new RegExp(`mirrors/${LINK}/sessions`));
    assert.ok(await exists(directory));
    await chmod(sessions, 0o700);
    assert.deepEqual(await noteIds(), ids, "the comment is still on the copy");
    const parked = (ok(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }))["parked"] as { id: string }[]).map((each) => each.id);
    assert.deepEqual(parked, ids);
    assert.ok(!(await exists(directory)));
  });
});

describe("删一条副本：删不成时不回 removed", { skip: POSIX_ONLY }, () => {
  const remove = (ids: string[]): Promise<Reply> => run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY], known: ids });

  test("meta 删不掉（sessions/ 是 0500）：两次都回 failed、点名那份 meta，副本、日志与产出都在；改回 0700 后 removed，留下删过的记号", { skip: NO_PERMISSION_BITS }, async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    const sessions = join(directory, "sessions");
    const meta = join(sessions, `${COPY}.meta.json`);
    const log = join(sessions, `${COPY}.jsonl`);
    const files = join(directory, "files", COPY);
    await writeFile(log, "{}\n");
    await mkdir(files, { recursive: true });
    await writeFile(join(files, "index.json"), "{}\n");
    await chmod(sessions, 0o500);
    const named = new RegExp(`~/\\.orbita-shared/mirrors/${LINK}/sessions/${COPY}\\.meta\\.json`);
    failed(await remove(ids), "failed", named);
    failed(await remove(ids), "failed", named);
    assert.ok(await exists(meta), "the copy is still there");
    assert.ok(await exists(log), "its log is kept with it");
    assert.ok(await exists(files), "and its produced files");
    await chmod(sessions, 0o700);
    assert.deepEqual(ok(await remove(ids))["removed"], [COPY]);
    assert.ok(!(await exists(meta)));
    assert.ok(!(await exists(log)));
    assert.ok(!(await exists(files)));
    assert.ok(await exists(join(sessions, `${COPY}.gone`)));
  });

  test("删过的记号写不进（那里是个文件夹）：两次都回 failed、点名 .gone；挪开后 removed，记号是一份文件", async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    const gone = join(directory, "sessions", `${COPY}.gone`);
    await mkdir(join(gone, "inside"), { recursive: true });
    const named = new RegExp(`~/\\.orbita-shared/mirrors/${LINK}/sessions/${COPY}\\.gone`);
    failed(await remove(ids), "failed", named);
    failed(await remove(ids), "failed", named);
    assert.ok(!(await exists(join(directory, "sessions", `${COPY}.meta.json`))));
    await rm(gone, { recursive: true });
    assert.deepEqual(ok(await remove(ids))["removed"], [COPY]);
    assert.ok((await stat(gone)).isFile());
  });
});

describe("副本的 sessions/ 是悬空软链：不当成一条副本都没有", { skip: SKIP }, () => {
  /** sessions/ 换成指到不存在处的软链（原来的挪开）；回「放回去」 */
  async function danglingSessions(directory: string): Promise<() => Promise<void>> {
    const sessions = join(directory, "sessions");
    await rename(sessions, `${sessions}.saved`);
    await symlink(join(home, "nowhere", "sessions"), sessions);
    return async () => {
      await rm(sessions);
      await rename(`${sessions}.saved`, sessions);
    };
  }
  const named = new RegExp(`mirrors/${LINK}/sessions exists but could not be read`);

  test("mirror-push 追加：两次都拒（unreadable、点名那份日志），软链目标那边什么都没建；放回后照常", async () => {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    const repair = await danglingSessions(join(shared(), "mirrors", LINK));
    const sha = createHash("sha256").update('{"type":"user"}\n').digest("hex");
    const first = '{"type":"user"}\n';
    const args = { identityId: ME, linkId: LINK, running: [], items: [{ sessionId: COPY, op: "append", expect: { generation: 0, bytes: 0 }, length: Buffer.byteLength(first), sha256: sha, source: { bytes: 100, anchor: "0".repeat(64) }, title: "副本", createdAt: 5 }] };
    for (const round of [1, 2]) {
      failed(await run("mirror-push", args, first), "unreadable", new RegExp(`mirrors/${LINK}/sessions/${COPY}\\.g\\d+\\.jsonl exists but could not be read`));
      assert.equal(await exists(join(home, "nowhere")), false, `call ${String(round)}`);
    }
    await repair();
    ok(await run("mirror-push", args, first));
  });

  test("mirror-state：两次都拒（unreadable、点名 sessions），不回空名单；放回后列出那条副本", async () => {
    const repair = await danglingSessions(await linkWithComment());
    failed(await run("mirror-state", { linkId: LINK }), "unreadable", named);
    failed(await run("mirror-state", { linkId: LINK }), "unreadable", named);
    await repair();
    assert.deepEqual((ok(await run("mirror-state", { linkId: LINK }))["sessions"] as { sessionId: string }[]).map((each) => each.sessionId), [COPY]);
  });

  test("mirror-remove / mirror-unlink：两次都拒，被引用副本上的评论一条不少；放回后删掉、评论挪开回给主人", async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    const repair = await danglingSessions(directory);
    for (const round of [1, 2]) {
      failed(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY], known: ids }), "unreadable", named);
      failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }), "unreadable", named);
      assert.ok(await exists(directory), `call ${String(round)}`);
    }
    await repair();
    assert.deepEqual(await noteIds(), ids, "the comment is still on the copy");
    const removed = ok(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY], known: ids }));
    assert.deepEqual(removed["removed"], [COPY]);
    assert.deepEqual((removed["parked"] as { id: string }[]).map((each) => each.id), ids);
  });
});

describe("people.json 在却读不出：写命令说读不出、点名 people.json，不说「还没起名」", { skip: SKIP }, () => {
  const writes = (): [string, Record<string, unknown>][] => [
    ["workspace-add", { identityId: ME, dir: join(home, "another"), name: "another" }],
    ["mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }],
    ["comment-post", { identityId: SAM, workspaceId: WS, about: COPY, text: "看看", anchor: ANCHOR }],
    ["session-rename", { identityId: ME, sessionId: COPY, title: "新名字" }],
    ["sign-in-start", { identityId: ME, agent: "claude-code" }],
    ["route-set", { identityId: ME, route: { kind: "direct", address: "alex@host-a" } }],
    ["mark-set", { identityId: ME, personId: SAM, mark: "invite" }],
  ];
  const forms: [string, (path: string) => Promise<void>][] = [
    ["坏 JSON", (path) => writeFile(path, '{"people": [')],
    ["悬空软链", async (path) => {
      await rm(path);
      await symlink(join(home, "nowhere", "people.json"), path);
    }],
  ];

  for (const [form, breakIt] of forms) {
    test(`${form}：七条写命令两次都回 unreadable-file 点名 people.json，~/.orbita-shared 里什么都没多；修好后照常`, async () => {
      await mkdir(join(home, "another"), { recursive: true });
      const path = join(shared(), "people.json");
      const saved = await readFile(path, "utf8");
      await breakIt(path);
      const before = await snapshot(shared());
      for (const _round of [1, 2]) {
        for (const [cmd, args] of writes()) failed(await run(cmd, args), "unreadable-file", /~\/\.orbita-shared\/people\.json exists but could not be read/);
      }
      assert.deepEqual(await snapshot(shared()), before, "nothing was written");
      for (const _round of [1, 2]) failed(await run("list", { identityId: ME }), "unreadable-file", /~\/\.orbita-shared\/people\.json exists but could not be read/);
      await rm(path);
      await writeFile(path, saved);
      ok(await run("workspace-add", { identityId: ME, dir: join(home, "another"), name: "another" }));
      ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
      assert.equal("unreadableRecords" in ok(await run("list", { identityId: ME })), false);
    });
  }

  test("名册读得出、里面没有这个 id，或者名册还不存在：照旧 no-identity（真的还没起名）", async () => {
    const stranger = "cc".repeat(16);
    failed(await run("mirror-link", { identityId: stranger, linkId: LINK, cloudWorkspaceId: WS }), "no-identity", /no name/);
    await rm(join(shared(), "people.json"));
    failed(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }), "no-identity", /no name/);
  });
});

/** 一棵目录下每一项的相对路径与内容（目录记成空串、软链记成它指向哪），比前后是否一样 */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (at: string, rel: string): Promise<void> => {
    for (const name of (await readdir(at)).sort()) {
      const path = join(at, name);
      const info = await lstat(path);
      const key = rel === "" ? name : `${rel}/${name}`;
      if (info.isSymbolicLink()) out[key] = `-> ${await readlink(path)}`;
      else if (info.isDirectory()) {
        out[key] = "";
        await walk(path, key);
      } else out[key] = await readFile(path, "utf8");
    }
  };
  await walk(dir, "");
  return out;
}

describe("删过的副本：删过的记号（.gone）是悬空软链也算删过", { skip: SKIP }, () => {
  test("主人往删过的副本上写评论：.gone 是悬空软链时两次都拒，换成普通文件照样拒；记号拿掉后（没删过）主人可以先写", async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    ok(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY], known: ids }));
    const gone = join(directory, "sessions", `${COPY}.gone`);
    await rm(gone);
    await symlink(join(home, "nowhere", "copy.gone"), gone);
    const post = { identityId: ME, workspaceId: WS, about: COPY, link: LINK, text: "主人写的", anchor: ANCHOR };
    const first = await run("comment-post", post);
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.deepEqual(await run("comment-post", post), first);
    await rm(gone);
    await writeFile(gone, "");
    assert.deepEqual(await run("comment-post", post), first);
    await rm(gone);
    ok(await run("comment-post", post));
  });
});

describe("副本的 sessions 是个普通文件：算在却读不出", { skip: SKIP }, () => {
  test("mirror-remove 与 mirror-state 两次都拒（unreadable、点名 sessions），评论一条不少；换回文件夹后删掉、评论挪开回给主人", async () => {
    const directory = await linkWithComment();
    const ids = await noteIds();
    const sessions = join(directory, "sessions");
    const saved = join(home, "saved-sessions");
    await rename(sessions, saved);
    await writeFile(sessions, "not a folder");
    const named = new RegExp(`mirrors/${LINK}/sessions exists but could not be read`);
    for (const _round of [1, 2]) {
      failed(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY], known: ids }), "unreadable", named);
      failed(await run("mirror-state", { linkId: LINK }), "unreadable", named);
    }
    await rm(sessions);
    await rename(saved, sessions);
    assert.deepEqual(await noteIds(), ids);
    const removed = ok(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY], known: ids }));
    assert.deepEqual(removed["removed"], [COPY]);
    assert.deepEqual((removed["parked"] as { id: string }[]).map((each) => each.id), ids);
  });
});
