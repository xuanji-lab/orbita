/**
 * 互联电脑上的助手：读不出的记录不拿来做删除、抄评论、写评论的决定；名单里认不出的条目不丢；
 * 智能体建的文件名不带控制字符。HOME 恒为 TMPDIR 下新建的临时目录，直接调真的助手。
 */
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";

const ME = "aa".repeat(16);
const SAM = "bb".repeat(16);
const WS = "ws-0123456789ab";
const LINK = "lk-0123456789abcdef";
const COPY = "11111111-1111-4111-8111-111111111111";
const PARENT = "44444444-4444-4444-8444-444444444444";
const SUB = "55555555-5555-4555-8555-555555555555";
const MINE = "66666666-6666-4666-8666-666666666666";
const ANCHOR = { turn: 1, role: "assistant", text: "x", before: "", after: "" };

let root = "";
let home = "";
let helperPath = "";
let ws = "";
const roots: string[] = [];

interface Reply {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

function run(cmd: string, args: Record<string, unknown>, body = ""): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [helperPath, "--stdin"], { env: { PATH: "/usr/bin:/bin", HOME: home } });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      const line = stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
      try {
        resolve(JSON.parse(line) as Reply);
      } catch {
        reject(new Error(`helper printed no JSON: ${stdout}`));
      }
    });
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n${body}`);
  });
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data ?? {};
}

function failed(reply: Reply, code: string): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, code, JSON.stringify(reply));
  return reply.error?.message ?? "";
}

const shared = (): string => join(home, ".orbita-shared");

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value), "utf8");
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-strict-reads-"));
  roots.push(root);
  home = join(root, "home dir");
  ws = join(home, "ws");
  helperPath = join(root, "helper.py");
  await mkdir(ws, { recursive: true });
  await mkdir(shared(), { recursive: true });
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
  await writeJson(join(shared(), "people.json"), {
    people: [
      { id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 },
      { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 },
    ],
  });
  await writeJson(join(shared(), "workspaces.json"), { workspaces: [{ id: WS, dir: ws, name: "ws", createdBy: { id: ME }, createdAt: 1 }] });
});

after(async () => {
  for (const each of roots) await rm(each, { recursive: true, force: true });
});

/**
 * 另一个进程拿住 notes.lock，release 才放。等在锁上的那条命令，正确的实现无论先后都过；
 * 一秒的等只决定「只在锁外查一次」的错实现能不能被看出来，不会让对的实现变红
 */
function holdNotesLock(): { held: Promise<void>; release: () => void; kill: () => void } {
  const holder = spawn("python3", ["-c", "import fcntl,sys\nf=open(sys.argv[1],'a')\nfcntl.flock(f.fileno(),fcntl.LOCK_EX)\nprint('held',flush=True)\nsys.stdin.read()\n", join(shared(), "notes.lock")], {
    env: { PATH: "/usr/bin:/bin", HOME: home },
  });
  const held = new Promise<void>((resolve, reject) => {
    holder.stdout.on("data", () => resolve());
    holder.on("error", reject);
  });
  return { held, release: () => holder.stdin.end(), kill: () => holder.kill("SIGKILL") };
}

async function notesBytes(): Promise<string> {
  return readFile(join(shared(), "notes.jsonl"), "utf8").catch(() => "");
}

/** 我共享上来的一条关联，上面一条副本、副本上 Sam 写的一条评论 */
async function linkWithComment(): Promise<string> {
  ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
  const sessions = join(shared(), "mirrors", LINK, "sessions");
  await writeJson(join(sessions, `${COPY}.meta.json`), { sessionId: COPY, generation: 1, bytes: 0, title: "副本", referred: true });
  ok(
    await run("comment-post", {
      identityId: SAM,
      workspaceId: WS,
      about: COPY,
      link: LINK,
      text: "这里看看",
      anchor: ANCHOR,
    }),
  );
  return join(shared(), "mirrors", LINK);
}

describe("link.json 在却读不出：停止共享、收回评论、删副本都失败（unreadable），什么都不动", { skip: POSIX_ONLY }, () => {
  for (const [what, damage] of [
    ["写到一半的 JSON", async (path: string) => writeFile(path, '{"linkId": "lk-')],
    ["不是一个对象", async (path: string) => writeFile(path, "[]")],
    ["一个文件夹占着这个名字", async (path: string) => rm(path).then(() => mkdir(path))],
  ] as const) {
    test(what, async () => {
      const directory = await linkWithComment();
      const linkJson = join(directory, "link.json");
      await damage(linkJson);
      const notes = await notesBytes();
      assert.match(notes, /这里看看/);
      assert.match(failed(await run("comment-collect", { identityId: ME, linkId: LINK }), "unreadable"), /link\.json/);
      failed(await run("comment-collect", { identityId: ME, linkId: LINK, sessionIds: [COPY] }), "unreadable");
      failed(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: [] }), "unreadable");
      failed(await run("mirror-unlink", { identityId: ME, linkId: LINK }), "unreadable");
      failed(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY], known: [] }), "unreadable");
      assert.ok(await exists(join(directory, "sessions", `${COPY}.meta.json`)), "the copy stays");
      assert.ok(!(await exists(join(directory, "sessions", `${COPY}.gone`))), "nothing marked gone");
      assert.equal(await notesBytes(), notes, "comments stay where they are");
      assert.ok(!(await exists(join(shared(), "parked-comments.json"))), "nothing parked");
      const trash = await readdir(join(shared(), "mirrors", ".trash")).catch(() => []);
      assert.deepEqual(trash, []);
    });
  }

  test("在锁里再读一次：停止共享等着 notes.lock 的时候 link.json 坏了，同样拒、目录不动", async () => {
    const directory = await linkWithComment();
    const ids = ((ok(await run("comment-collect", { identityId: ME, linkId: LINK }))["notes"] as { id: string }[]) ?? []).map((note) => note.id);
    const holder = holdNotesLock();
    try {
      await holder.held;
      const pending = run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await writeFile(join(directory, "link.json"), '{"linkId": "lk-');
      holder.release();
      failed(await pending, "unreadable");
      assert.ok(await exists(join(directory, "sessions", `${COPY}.meta.json`)));
      assert.match(await notesBytes(), /这里看看/);
    } finally {
      holder.kill();
    }
  });

  test("在锁里再核对主人：停止共享等着 notes.lock 的时候 link.json 换成了 Sam 的，拒（refused）、副本与评论不动", async () => {
    const directory = await linkWithComment();
    const ids = ((ok(await run("comment-collect", { identityId: ME, linkId: LINK }))["notes"] as { id: string }[]) ?? []).map((note) => note.id);
    const linkJson = join(directory, "link.json");
    const link = JSON.parse(await readFile(linkJson, "utf8")) as Record<string, unknown>;
    assert.equal(link["ownerId"], ME);
    const notes = await notesBytes();
    const holder = holdNotesLock();
    try {
      await holder.held;
      const pending = run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await writeJson(linkJson, { ...link, ownerId: SAM });
      holder.release();
      failed(await pending, "refused");
      assert.ok(await exists(join(directory, "sessions", `${COPY}.meta.json`)), "the copy stays");
      assert.equal(await notesBytes(), notes, "comments stay where they are");
      assert.ok(!(await exists(join(shared(), "parked-comments.json"))), "nothing parked");
      assert.deepEqual(await readdir(join(shared(), "mirrors", ".trash")).catch(() => []), []);
    } finally {
      holder.kill();
    }
  });

  test("对照：读得出就照常收、照常删；关联目录根本不在算删过", async () => {
    const directory = await linkWithComment();
    const collected = ok(await run("comment-collect", { identityId: ME, linkId: LINK }));
    assert.deepEqual(collected["referred"], [COPY]);
    const ids = (collected["notes"] as { id: string }[]).map((note) => note.id);
    assert.equal(ids.length, 1);
    ok(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: ids }));
    assert.ok(!(await exists(directory)));
    assert.deepEqual(ok(await run("mirror-unlink", { identityId: ME, linkId: LINK, known: [] }))["existed"], false);
  });
});

describe("comment-import 与 comment-post 同一道：删过的副本（.gone）不收", { skip: POSIX_ONLY }, () => {
  const entry = (key: string) => ({ key, about: COPY, text: "本机写的", anchor: ANCHOR, at: 1 });

  test("副本删过：import 拒（unaddressable），一条都不写；副本还没传上来、没删过：照收", async () => {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    const imported = ok(await run("comment-import", { identityId: ME, linkId: LINK, entries: [entry("0123456789abcdef")] }));
    assert.equal(Object.keys(imported["ids"] as object).length, 1, "before the copy is uploaded the owner may already bring comments");
    ok(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY], known: [...(await noteIds())] }));
    assert.ok(await exists(join(shared(), "mirrors", LINK, "sessions", `${COPY}.gone`)));
    const before = await notesBytes();
    failed(
      await run("comment-post", { identityId: ME, workspaceId: WS, about: COPY, link: LINK, text: "x", anchor: ANCHOR }),
      "unaddressable",
    );
    failed(await run("comment-import", { identityId: ME, linkId: LINK, entries: [entry("1123456789abcdef")] }), "unaddressable");
    assert.equal(await notesBytes(), before);
  });

  test("在锁里再看一次：import 等着 notes.lock 的时候副本被删了，同样拒", async () => {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    const holder = holdNotesLock();
    try {
      await holder.held;
      const pending = run("comment-import", { identityId: ME, linkId: LINK, entries: [entry("2123456789abcdef")] });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await mkdir(join(shared(), "mirrors", LINK, "sessions"), { recursive: true });
      await writeFile(join(shared(), "mirrors", LINK, "sessions", `${COPY}.gone`), "");
      holder.release();
      failed(await pending, "unaddressable");
      assert.doesNotMatch(await notesBytes(), /本机写的/);
    } finally {
      holder.kill();
    }
  });
});

/** 在一个 python 进程里直接调助手的 stop_subs_of 与 sub_offer（起真的回合要 ps 认得出包装进程，这里只看它们怎么读名单） */
const IN_PROCESS = String.raw`import json, os, sys
ns = {"__name__": "orbita_helper", "__file__": sys.argv[1]}
with open(sys.argv[1], "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), sys.argv[1], "exec"), ns)
home = os.path.expanduser("~")
offer = ns["sub_offer"](home, sys.argv[2], [])
print(json.dumps({"stop": ns["stop_subs_of"](home, sys.argv[2], None), "earlier": offer["earlier"], "earlierUnreadable": offer.get("earlierUnreadable") is True}))
`;

function inProcess(parent: string): Promise<{ stop: unknown; earlier: unknown; earlierUnreadable: unknown }> {
  return new Promise((resolve, reject) => {
    const script = join(root, "in-process.py");
    void writeFile(script, IN_PROCESS, "utf8").then(() => {
      const child = spawn("python3", [script, helperPath, parent], { env: { PATH: "/usr/bin:/bin", HOME: home } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", () => {
        try {
          resolve(JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { stop: unknown; earlier: unknown; earlierUnreadable: unknown });
        } catch {
          reject(new Error(`no JSON: ${stdout} ${stderr}`));
        }
      });
    }, reject);
  });
}

/**
 * 在一个 python 进程里直接调助手的 cmd_stop：这一轮的 pid 文件照真的写；只换掉它认包装进程、发信号的那几处
 * （pid_alive、ps、os.killpg），让发起会话算在跑、停它不真杀任何进程。回 {reply, killed}
 */
const STOP_IN_PROCESS = String.raw`import json, os, subprocess, sys
ns = {"__name__": "orbita_helper", "__file__": sys.argv[1]}
with open(sys.argv[1], "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), sys.argv[1], "exec"), ns)
home = os.path.expanduser("~")
sid, turn, me = sys.argv[2], sys.argv[3], sys.argv[4]
runs = os.path.join(home, ".orbita-shared", "runs", sid)
os.makedirs(runs, exist_ok=True)
with open(os.path.join(runs, turn + ".pid"), "w", encoding="utf-8") as handle:
    json.dump({"pid": 424242, "pgid": 424242}, handle)
killed = []
ns["pid_alive"] = lambda pid: pid == 424242 and not killed
real_run = subprocess.run
class Ps:
    stdout = b"python3 /home/x/.orbita-shared/bin/helper-0123456789ab.py --run"
def run(argv, *args, **kwargs):
    if argv[:1] == ["ps"]:
        return Ps()
    return real_run(argv, *args, **kwargs)
subprocess.run = run
os.killpg = lambda pgid, sig: killed.append(pgid)
reply = ns["cmd_stop"]({"sessionId": sid, "turnId": turn, "identityId": me})
print(json.dumps({"reply": reply, "killed": killed}))
`;

function stopInProcess(parent: string, turn: string): Promise<{ reply: Record<string, unknown>; killed: number[] }> {
  return new Promise((resolve, reject) => {
    const script = join(root, "stop-in-process.py");
    void writeFile(script, STOP_IN_PROCESS, "utf8").then(() => {
      const child = spawn("python3", [script, helperPath, parent, turn, ME], { env: { PATH: "/usr/bin:/bin", HOME: home } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", () => {
        try {
          resolve(JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { reply: Record<string, unknown>; killed: number[] });
        } catch {
          reject(new Error(`no JSON: ${stdout} ${stderr}`));
        }
      });
    }, reject);
  });
}

async function noteIds(): Promise<string[]> {
  const notes = await notesBytes();
  return notes
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { id?: string; kind?: string })
    .filter((record) => record.kind === "note" && typeof record.id === "string")
    .map((record) => record.id ?? "");
}

describe("删发起会话时 subs.json 读不出：拒（unreadable-file），一样都不删", { skip: POSIX_ONLY }, () => {
  async function parentWithSub(): Promise<{ subFile: string; subsJson: string }> {
    const dir = join(shared(), "agent", PARENT);
    await mkdir(dir, { recursive: true });
    await writeJson(join(dir, "session.json"), { sessionId: PARENT, dir: ws, title: "发起会话", createdAt: 1, by: { id: ME } });
    await writeFile(join(dir, "log.jsonl"), `${JSON.stringify({ orbita: "session-jsonl", version: 1 })}\n`, "utf8");
    const subsJson = join(dir, "subs.json");
    await writeJson(subsJson, { subs: [{ sessionId: SUB, agent: "claude-code", title: "子会话", at: 1, turnId: "aaaaaaaaaaaa" }] });
    const project = join(home, ".claude", "projects", "-ws");
    await mkdir(project, { recursive: true });
    const line = (sid: string, text: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: text }, cwd: ws, uuid: "u1" })}\n${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好" }] }, cwd: ws, uuid: "a1", sessionId: sid })}\n`;
    const subFile = join(project, `${SUB}.jsonl`);
    await writeFile(subFile, line(SUB, "子会话的活"), "utf8");
    await writeFile(join(project, `${MINE}.jsonl`), line(MINE, "我自己开的"), "utf8");
    await writeJson(join(shared(), "owners.json"), {
      owners: [
        { sessionId: PARENT, id: ME, at: 1 },
        { sessionId: SUB, id: ME, at: 1, via: "agent" },
        { sessionId: MINE, id: ME, at: 1 },
      ],
    });
    return { subFile, subsJson };
  }

  for (const [what, damage] of [
    ["写到一半的 JSON", async (path: string) => writeFile(path, '{"subs": [')],
    ["一个文件夹占着这个名字", async (path: string) => rm(path).then(() => mkdir(path))],
  ] as const) {
    test(`${what}：发起会话不删；子会话也不能当成普通会话单独删`, async () => {
      const { subFile, subsJson } = await parentWithSub();
      await damage(subsJson);
      assert.match(failed(await run("session-delete", { identityId: ME, sessionId: PARENT }), "unreadable-file"), /subs\.json/);
      failed(await run("session-delete", { identityId: ME, sessionId: SUB }), "unreadable-file");
      assert.ok(await exists(join(shared(), "agent", PARENT, "log.jsonl")), "the parent stays");
      assert.ok(await exists(subFile), "the sub-session stays");
      assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), [], "nothing went into deleted/");
      ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
      assert.ok(!(await exists(join(home, ".claude", "projects", "-ws", `${MINE}.jsonl`))), "a session no agent started is deleted as before");
    });
  }

  /** agent/ 换成指到不存在处的软链（原来的挪开）；回「放回去」 */
  async function danglingAgent(): Promise<() => Promise<void>> {
    const agent = join(shared(), "agent");
    await rename(agent, `${agent}.saved`);
    await symlink(join(home, "nowhere", "agent"), agent);
    return async () => {
      await rm(agent);
      await rename(`${agent}.saved`, agent);
    };
  }

  test("agent/ 是悬空软链：两次删那条子会话都拒（点名 agent/），一样都不进 deleted/；放回后按子会话拒（随发起会话一起删）", async () => {
    const { subFile } = await parentWithSub();
    const repair = await danglingAgent();
    for (const round of [1, 2]) {
      assert.match(failed(await run("session-delete", { identityId: ME, sessionId: SUB }), "unreadable-file"), /~\/\.orbita-shared\/agent\/ exists/, `call ${String(round)}`);
      assert.ok(await exists(subFile), "the sub-session stays");
      assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), [], "nothing went into deleted/");
    }
    failed(await run("session-rename", { identityId: ME, sessionId: MINE, title: "新名字" }), "unreadable-file");
    await repair();
    assert.match(failed(await run("session-delete", { identityId: ME, sessionId: SUB }), "invalid"), /sub-session/);
    assert.ok(await exists(subFile));
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "新名字" }));
  });

  test("agent/ 是悬空软链：list 照样成功，两次都说 agent/ 读不出（subsUnreadable、unreadableMore），不默默少列；放回后发起会话列回来、不再带", async () => {
    await parentWithSub();
    const repair = await danglingAgent();
    for (const round of [1, 2]) {
      const listed = ok(await run("list", { identityId: ME }));
      assert.deepEqual(listed["subsUnreadable"], ["agent/"], `call ${String(round)}`);
      assert.deepEqual(listed["unreadableRecords"], ["~/.orbita-shared/agent/"]);
      assert.equal(listed["unreadableMore"], true, "the client is told the listing is not complete");
      const probed = ok(await run("list", { identityId: ME, probe: [PARENT] }))["probed"] as Record<string, string>;
      assert.equal(probed[PARENT], "unreadable", "the parent is not reported gone");
    }
    await repair();
    const listed = ok(await run("list", { identityId: ME, probe: [PARENT] }));
    assert.equal("subsUnreadable" in listed, false);
    assert.equal("unreadableMore" in listed, false);
    assert.equal("unreadableRecords" in listed, false);
    const sessions = (listed["workspaces"] as { sessions: { id: string }[] }[]).flatMap((each) => each.sessions.map((session) => session.id));
    assert.ok(sessions.includes(PARENT), JSON.stringify(sessions));
    assert.equal((listed["probed"] as Record<string, string>)[PARENT], "present");
  });

  test("agent/<发起会话> 是悬空软链：删它点名它的 session.json、删子会话点名它的 subs.json，两次都拒；放回后按子会话拒", async () => {
    const { subFile } = await parentWithSub();
    const dir = join(shared(), "agent", PARENT);
    await rename(dir, `${dir}.saved`);
    await symlink(join(home, "nowhere", PARENT), dir);
    for (const round of [1, 2]) {
      assert.match(failed(await run("session-delete", { identityId: ME, sessionId: PARENT }), "unreadable-file"), new RegExp(`agent/${PARENT}/session\\.json`), `call ${String(round)}`);
      assert.match(failed(await run("session-delete", { identityId: ME, sessionId: SUB }), "unreadable-file"), new RegExp(`agent/${PARENT}/subs\\.json`), `call ${String(round)}`);
      assert.ok(await exists(subFile));
    }
    await rm(dir);
    await rename(`${dir}.saved`, dir);
    assert.match(failed(await run("session-delete", { identityId: ME, sessionId: SUB }), "invalid"), /sub-session/);
  });

  test("发起会话的 log.jsonl 是悬空软链：两次 list 都把它记进 unreadable、问它回 unreadable，不默默少列；放回后列出", async () => {
    await parentWithSub();
    const log = join(shared(), "agent", PARENT, "log.jsonl");
    await rename(log, `${log}.saved`);
    await symlink(join(home, "nowhere", "log.jsonl"), log);
    for (const round of [1, 2]) {
      const listed = ok(await run("list", { identityId: ME, probe: [PARENT] }));
      assert.ok((listed["unreadable"] as string[] | undefined)?.includes(PARENT), `call ${String(round)}: ${JSON.stringify(listed["unreadable"])}`);
      assert.equal((listed["probed"] as Record<string, string>)[PARENT], "unreadable");
    }
    await rm(log);
    await rename(`${log}.saved`, log);
    const listed = ok(await run("list", { identityId: ME, probe: [PARENT] }));
    assert.equal("unreadable" in listed, false);
    assert.equal((listed["probed"] as Record<string, string>)[PARENT], "present");
  });

  test("停发起会话、开它的下一轮、列表：读不出就说读不出，不当成一条子会话都没有", async () => {
    const { subsJson } = await parentWithSub();
    const readable = await inProcess(PARENT);
    assert.equal(readable.stop, null);
    assert.deepEqual((readable.earlier as { sessionId: string }[]).map((each) => each.sessionId), [SUB]);
    assert.equal(readable.earlierUnreadable, false);
    assert.equal("subsUnreadable" in ok(await run("list", { identityId: ME })), false);
    await writeFile(subsJson, '{"subs": [');
    const broken = await inProcess(PARENT);
    assert.match(String(broken.stop), /subs\.json/, "stopping the parent says its sub-sessions could not be read");
    assert.deepEqual(broken.earlier, []);
    assert.equal(broken.earlierUnreadable, true, "the next turn is told the list could not be read");
    const brokenList = ok(await run("list", { identityId: ME }));
    assert.deepEqual(brokenList["subsUnreadable"], [PARENT]);
    assert.deepEqual(brokenList["unreadableRecords"], [`~/.orbita-shared/agent/${PARENT}/subs.json`]);
  });

  test("停发起会话正在跑的一轮（cmd_stop）：subs.json 读不出时照样停这一轮，回执说子会话没停（subs-unreadable）", async () => {
    const { subsJson } = await parentWithSub();
    await writeFile(subsJson, '{"subs": [');
    const { reply, killed } = await stopInProcess(PARENT, "bbbbbbbbbbbb");
    assert.deepEqual(killed, [424242], "the parent's turn is stopped anyway");
    assert.equal(reply["stopped"], true);
    assert.equal(reply["reason"], "subs-unreadable", "the reply does not pretend there were no sub-sessions");
    assert.match(String(reply["detail"]), /subs\.json/);
  });

  test("对照：subs.json 读得出时停这一轮，回执只有 stopped，没有 reason", async () => {
    await parentWithSub();
    const { reply, killed } = await stopInProcess(PARENT, "bbbbbbbbbbbb");
    assert.deepEqual(killed, [424242]);
    assert.deepEqual(reply, { stopped: true });
  });

  test("对照：读得出时子会话跟发起会话一起进 deleted/；单独删子会话拒（invalid）", async () => {
    const { subFile } = await parentWithSub();
    failed(await run("session-delete", { identityId: ME, sessionId: SUB }), "invalid");
    ok(await run("session-delete", { identityId: ME, sessionId: PARENT }));
    assert.ok(!(await exists(subFile)));
    assert.ok(!(await exists(join(shared(), "agent", PARENT))));
  });
});

describe("在却读不出的不当成没有（absent）：notes.jsonl、智能体会话的 log.jsonl 是悬空软链", { skip: POSIX_ONLY }, () => {
  /** 一条没经引用传上来的副本（删它不挪评论）、Sam 在上面的一条评论；notes.jsonl 换成悬空软链，回「放回去」 */
  async function plainCopyWithDanglingNotes(): Promise<{ directory: string; repair: () => Promise<void> }> {
    ok(await run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
    const directory = join(shared(), "mirrors", LINK);
    await writeJson(join(directory, "sessions", `${COPY}.meta.json`), { sessionId: COPY, generation: 1, bytes: 0, title: "副本" });
    ok(await run("comment-post", { identityId: SAM, workspaceId: WS, about: COPY, link: LINK, text: "这里看看", anchor: ANCHOR }));
    const notes = join(shared(), "notes.jsonl");
    await rename(notes, `${notes}.saved`);
    await symlink(join(home, "nowhere", "notes.jsonl"), notes);
    return {
      directory,
      repair: async () => {
        await rm(notes);
        await rename(`${notes}.saved`, notes);
      },
    };
  }

  test("删副本（不带 known）：两次都拒并点名 notes.jsonl，副本留着、不记 .gone；放回后照常删、评论跟着删", async () => {
    const { directory, repair } = await plainCopyWithDanglingNotes();
    for (const round of [1, 2]) {
      const message = failed(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY] }), "unreadable-file");
      assert.match(message, /~\/\.orbita-shared\/notes\.jsonl exists/, `call ${String(round)}`);
      assert.ok(await exists(join(directory, "sessions", `${COPY}.meta.json`)), "the copy stays");
      assert.ok(!(await exists(join(directory, "sessions", `${COPY}.gone`))));
    }
    await repair();
    ok(await run("mirror-remove", { identityId: ME, linkId: LINK, sessionIds: [COPY] }));
    assert.doesNotMatch(await notesBytes(), /这里看看/);
  });

  test("停止共享（不带 known）：关联在与不在两条路都拒并点名 notes.jsonl；放回后照常删", async () => {
    const { directory, repair } = await plainCopyWithDanglingNotes();
    for (const round of [1, 2]) {
      assert.match(failed(await run("mirror-unlink", { identityId: ME, linkId: LINK }), "unreadable-file"), /notes\.jsonl/, `call ${String(round)}`);
      assert.ok(await exists(directory), "the link stays");
    }
    await rename(directory, `${directory}.saved`);
    assert.match(failed(await run("mirror-unlink", { identityId: ME, linkId: LINK }), "unreadable-file"), /notes\.jsonl/, "the link directory is not there");
    await rename(`${directory}.saved`, directory);
    await repair();
    ok(await run("mirror-unlink", { identityId: ME, linkId: LINK }));
    assert.ok(!(await exists(directory)));
    assert.doesNotMatch(await notesBytes(), /这里看看/);
  });

  test("智能体会话的 log.jsonl 是悬空软链：转录、ref-locate 两次都拒并点名它，不回 not-found；放回后照常读", async () => {
    const dir = join(shared(), "agent", PARENT);
    await mkdir(dir, { recursive: true });
    await writeJson(join(dir, "session.json"), { sessionId: PARENT, dir: ws, title: "发起会话", createdAt: 1, by: { id: ME } });
    const log = join(dir, "log.jsonl");
    await writeFile(log, `${JSON.stringify({ orbita: "session-jsonl", version: 1 })}\n`, "utf8");
    await rename(log, `${log}.saved`);
    await symlink(join(home, "nowhere", "log.jsonl"), log);
    const named = new RegExp(`~/\\.orbita-shared/agent/${PARENT}/log\\.jsonl exists`);
    for (const round of [1, 2]) {
      assert.match(failed(await run("transcript", { identityId: ME, sessionId: PARENT, offset: 0 }), "unreadable-file"), named, `call ${String(round)}`);
      assert.match(failed(await run("ref-locate", { identityId: ME, sessionId: PARENT }), "unreadable-file"), named, `call ${String(round)}`);
    }
    await rm(log);
    await rename(`${log}.saved`, log);
    assert.ok((ok(await run("transcript", { identityId: ME, sessionId: PARENT, offset: 0 }))["size"] as number) > 0);
    assert.equal(ok(await run("ref-locate", { identityId: ME, sessionId: PARENT }))["path"], realpathSync(log));
  });

  test("对照：智能体会话的目录在、log.jsonl 还没写出来（不在）：照旧当成没有这条，回 not-found", async () => {
    const dir = join(shared(), "agent", PARENT);
    await mkdir(dir, { recursive: true });
    await writeJson(join(dir, "session.json"), { sessionId: PARENT, dir: ws, title: "发起会话", createdAt: 1, by: { id: ME } });
    failed(await run("transcript", { identityId: ME, sessionId: PARENT, offset: 0 }), "not-found");
    failed(await run("ref-locate", { identityId: ME, sessionId: PARENT }), "not-found");
  });
});

describe("workspaces.json 里认不出的条目：list 照样成功、跳过它们、说跳过了几条；改名单的命令原样留着它们", { skip: POSIX_ONLY }, () => {
  test("空 id、相对路径、空名字、不是对象、目录重复：跳过并计数；add / attach / detach / remove 之后它们与顶层别的键一个不少", async () => {
    const other = join(home, "other");
    const extra = join(home, "extra");
    const fresh = join(home, "fresh");
    await mkdir(other, { recursive: true });
    await mkdir(extra, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const good = { id: WS, dir: ws, name: "ws", createdBy: { id: ME }, createdAt: 1 };
    const later = { id: "ws-bbbbbbbbbbbb", dir: other, name: "other", createdAt: 2, future: { kept: [1, 2.5, "三"] } };
    const odd: unknown[] = [
      { id: "", dir: join(home, "a"), name: "空 id" },
      { id: "ws-cccccccccccc", dir: "relative/dir", name: "相对" },
      { id: "ws-dddddddddddd", dir: fresh, name: "" },
      "一个字符串",
      42,
      null,
      [1, 2],
      { id: "ws-eeeeeeeeeeee", dir: ws, name: "重复的目录" },
    ];
    const path = join(shared(), "workspaces.json");
    await writeJson(path, { v: 3, workspaces: [good, odd[0], odd[1], later, ...odd.slice(2)], note: "别的键" });
    const listed = ok(await run("list", { identityId: ME }));
    assert.deepEqual(
      (listed["workspaces"] as { id: string }[]).map((entry) => entry.id),
      [WS, "ws-bbbbbbbbbbbb"],
    );
    assert.equal(listed["workspacesSkipped"], odd.length);
    const keptAll = async (why: string): Promise<{ workspaces: unknown[] }> => {
      const now = JSON.parse(await readFile(path, "utf8")) as { v: unknown; note: unknown; workspaces: unknown[] };
      assert.equal(now.v, 3, why);
      assert.equal(now.note, "别的键", why);
      for (const entry of [...odd, later]) {
        assert.ok(
          now.workspaces.some((each) => JSON.stringify(each) === JSON.stringify(entry)),
          `${why}: ${JSON.stringify(entry)} is still there as it was`,
        );
      }
      return now;
    };
    const added = ok(await run("workspace-add", { identityId: ME, dir: fresh, name: "fresh" }));
    await keptAll("workspace-add");
    ok(await run("workspace-attach", { identityId: ME, workspaceId: WS, dir: extra }));
    await keptAll("workspace-attach");
    ok(await run("workspace-detach", { identityId: ME, workspaceId: WS, dir: extra }));
    await keptAll("workspace-detach");
    ok(await run("workspace-remove", { identityId: ME, id: added["id"] }));
    const after = await keptAll("workspace-remove");
    assert.equal(after.workspaces.length, odd.length + 2);
    failed(await run("workspace-remove", { identityId: ME, dir: join(home, "a") }), "not-found");
    failed(await run("workspace-attach", { identityId: ME, workspaceId: "ws-dddddddddddd", dir: extra }), "not-found");
    await keptAll("a command never removes or changes an entry it does not understand");
    assert.equal(ok(await run("list", { identityId: ME }))["workspacesSkipped"], odd.length);
  });

  test("都认得出：不带 workspacesSkipped", async () => {
    assert.equal("workspacesSkipped" in ok(await run("list", { identityId: ME })), false);
  });
});

describe("agent-write：新建的文件名、文件夹名带控制字符就拒，说清楚，什么都不建", { skip: POSIX_ONLY }, () => {
  for (const name of ["a\nb.txt", "tab\there.md", "cr\r.md", "nul-ish\u0007.md", "sep\u2028.md"]) {
    test(JSON.stringify(name), async () => {
      const message = failed(await run("agent-write", { path: `~/notes/${name}` }, "x"), "invalid");
      assert.match(message, /control character/);
      // 只看这一次会建的那几段：macOS 上 Apple 的 python3 会在临时 HOME 里自己建 Library/，整份比 HOME 的列表会误报
      assert.equal(await exists(join(home, "notes")), false, "the folder to create is not created");
      assert.deepEqual((await readdir(home)).filter((entry) => entry === name || entry.includes(name)), []);
    });
  }

  test("要新建的上级文件夹带换行：同样拒，文件夹也不建", async () => {
    failed(await run("agent-write", { path: "~/new\nfolder/plan.md" }, "x"), "invalid");
    assert.ok(!(await exists(join(home, "new\nfolder"))));
  });

  test("对照：普通名字（含空格、中文）照常写；已经在的带换行的文件夹里写普通名字照常", async () => {
    ok(await run("agent-write", { path: "~/notes/计划 v2.md" }, "x"));
    await mkdir(join(home, "old\nfolder"));
    const written = ok(await run("agent-write", { path: "~/old\nfolder/plan.md" }, "y"));
    assert.equal(await readFile(join(home, "old\nfolder", "plan.md"), "utf8"), "y");
    assert.equal(written["created"], true);
  });
});

describe("不碰的地方按真正打开或新建的那个文件判：.ssh 里指到外面的单个文件软链、悬空的软链", { skip: POSIX_ONLY }, () => {
  test(".ssh/authorized_keys 是指到 ~/dotfiles/ak 的软链：经 ~/dotfiles/ak 读、写都拒，原文件不变", async () => {
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(join(home, "dotfiles"), { recursive: true });
    await writeFile(join(home, "dotfiles", "ak"), "ssh-ed25519 AAAA mine\n");
    await symlink(join(home, "dotfiles", "ak"), join(home, ".ssh", "authorized_keys"));
    await writeFile(join(home, "dotfiles", "id_ed25519"), "PRIVATE");
    await symlink(join(home, "dotfiles", "id_ed25519"), join(home, ".ssh", "id_ed25519"));
    failed(await run("agent-read", { path: "~/dotfiles/ak" }), "protected");
    failed(await run("agent-read", { path: "~/dotfiles/id_ed25519" }), "protected");
    failed(await run("agent-write", { path: "~/dotfiles/ak" }, "ssh-ed25519 AAAA evil\n"), "protected");
    assert.equal(await readFile(join(home, "dotfiles", "ak"), "utf8"), "ssh-ed25519 AAAA mine\n");
    ok(await run("agent-write", { path: "~/dotfiles/notes.md" }, "x"));
    ok(await run("agent-read", { path: "~/dotfiles/notes.md" }));
  });

  test("~/.ssh 是悬空软链（指到还不存在的 ~/dotfiles/ssh）：经那条路径新建 authorized_keys 拒，什么都不建", async () => {
    await symlink(join(home, "dotfiles", "ssh"), join(home, ".ssh"));
    failed(await run("agent-write", { path: "~/dotfiles/ssh/authorized_keys" }, "ssh-ed25519 AAAA evil\n"), "protected");
    assert.ok(!(await exists(join(home, "dotfiles"))));
  });

  test(".ssh 里的 authorized_keys 是悬空软链（指到还不存在的 ~/dotfiles/ak2）：经那条路径新建拒", async () => {
    await mkdir(join(home, ".ssh"), { recursive: true });
    await symlink(join(home, "dotfiles", "ak2"), join(home, ".ssh", "authorized_keys"));
    failed(await run("agent-write", { path: "~/dotfiles/ak2" }, "ssh-ed25519 AAAA evil\n"), "protected");
    assert.ok(!(await exists(join(home, "dotfiles", "ak2"))));
    ok(await run("agent-write", { path: "~/dotfiles/other.md" }, "x"));
  });

  test(".ssh 里一条指到外面目录的软链（~/.ssh/config.d → ~/dotfiles/conf）：那个目录里的文件读、写都拒", async () => {
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(join(home, "dotfiles", "conf"), { recursive: true });
    await writeFile(join(home, "dotfiles", "conf", "hosts"), "Host x\n");
    await symlink(join(home, "dotfiles", "conf"), join(home, ".ssh", "config.d"));
    failed(await run("agent-read", { path: "~/dotfiles/conf/hosts" }), "protected");
    failed(await run("agent-write", { path: "~/dotfiles/conf/new" }, "x"), "protected");
    assert.ok(!(await exists(join(home, "dotfiles", "conf", "new"))));
  });

  test(".orbita-shared 里指到外面的单个文件软链同样拒", async () => {
    await mkdir(join(home, "elsewhere"), { recursive: true });
    await writeFile(join(home, "elsewhere", "people.json"), "{}");
    await rm(join(shared(), "people.json"));
    await symlink(join(home, "elsewhere", "people.json"), join(shared(), "people.json"));
    failed(await run("agent-write", { path: "~/elsewhere/people.json" }, "{}"), "protected");
  });
});
