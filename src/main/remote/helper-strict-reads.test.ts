/**
 * 互联电脑上的助手：读不出的记录不拿来做删除、抄评论、写评论的决定；名单里认不出的条目不丢；
 * 智能体建的文件名不带控制字符。HOME 恒为 TMPDIR 下新建的临时目录，直接调真的助手。
 */
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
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
    assert.deepEqual(ok(await run("list", { identityId: ME }))["subsUnreadable"], [PARENT]);
  });

  test("对照：读得出时子会话跟发起会话一起进 deleted/；单独删子会话拒（invalid）", async () => {
    const { subFile } = await parentWithSub();
    failed(await run("session-delete", { identityId: ME, sessionId: SUB }), "invalid");
    ok(await run("session-delete", { identityId: ME, sessionId: PARENT }));
    assert.ok(!(await exists(subFile)));
    assert.ok(!(await exists(join(shared(), "agent", PARENT))));
  });
});

