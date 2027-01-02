/**
 * 副本删掉之前、之后才到的评论（真的助手，临时 HOME），谁写的都一样：副本不在了或正被删，锁里拒（unaddressable），文件里不多一条。
 * 主人自己的评论照旧可以早于副本传上来；删过又重新传上来的，照常能写。
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";

/**
 * 照常跑助手，只在第一次拿 notes.lock 之前，先让另一个助手进程把 HOOK_REQUEST 那条请求整个跑完：
 * 评论在锁外看过副本、进锁之前，副本恰好被删
 */
const HOOKED = String.raw`import json, os, subprocess, sys
helper = sys.argv[1]
request = os.environ.get("HOOK_REQUEST", "")
sys.argv = [helper, "--stdin"]
with open(helper, "r", encoding="utf-8") as handle:
    source = handle.read()
space = {"__name__": "hooked_helper", "__file__": helper}
exec(compile(source, helper, "exec"), space)
real_enter = space["NotesLock"].__enter__
fired = {"done": False}
def enter(self):
    if request and not fired["done"]:
        fired["done"] = True
        subprocess.run([sys.executable, helper, "--stdin"], input=(request + "\n").encode("utf-8"), stdout=subprocess.DEVNULL, check=False)
    return real_enter(self)
space["NotesLock"].__enter__ = enter
space["main"]()
`;

let root = "";
let home = "";
let helperPath = "";
let hookedPath = "";

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-comment-gone-test-"));
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  hookedPath = join(root, "hooked.py");
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
  await writeFile(hookedPath, HOOKED, "utf8");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const ME = "aa".repeat(16);
const SAM = "bb".repeat(16);
const WS = "ws-0123456789ab";
const LINK = "lk-0123456789abcdef";
const SID = "11111111-1111-4111-8111-111111111111";
const NEVER_UPLOADED = "33333333-3333-4333-8333-333333333333";
const ANCHOR = { turn: 1, role: "user", text: "那一句", before: "", after: "" };

interface Reply {
  ok: boolean;
  data: Record<string, unknown>;
  error: string | null;
}

function runHelper(cmd: string, args: Record<string, unknown>, stdin = "", hook: { cmd: string; args: Record<string, unknown> } | null = null): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const argv = hook === null ? [helperPath, "--stdin"] : [hookedPath, helperPath];
    const child = spawn("python3", argv, {
      env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", HOME: home, HOOK_REQUEST: hook === null ? "" : JSON.stringify(hook) },
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      const last = stdout.trim().split("\n").at(-1) ?? "";
      const parsed = (last === "" ? { ok: false } : JSON.parse(last)) as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } };
      resolve({ ok: parsed.ok, data: parsed.data ?? {}, error: parsed.error?.code ?? null });
    });
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n${stdin}`);
  });
}

const shared = (): string => join(home, ".orbita-shared");

async function setup(): Promise<void> {
  await rm(home, { recursive: true, force: true });
  await mkdir(shared(), { recursive: true });
  await writeFile(
    join(shared(), "people.json"),
    JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }, { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 }] }),
  );
  await writeFile(join(shared(), "workspaces.json"), JSON.stringify({ workspaces: [{ id: WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 }] }));
  assert.equal((await runHelper("mirror-link", { linkId: LINK, cloudWorkspaceId: WS, identityId: ME, client: { name: "orbita", version: "0" } })).ok, true);
}

async function pushCopy(sid: string, generation = 0): Promise<void> {
  const line = '{"n":1}\n';
  const item = {
    sessionId: sid,
    op: "append",
    expect: { generation, bytes: 0 },
    length: Buffer.byteLength(line),
    sha256: createHash("sha256").update(line).digest("hex"),
    source: { bytes: 8, anchor: "0".repeat(64) },
    title: "t",
    createdAt: 5,
  };
  const reply = await runHelper("mirror-push", { linkId: LINK, identityId: ME, running: [], items: [item] }, line);
  assert.equal(reply.ok, true, String(reply.error));
}

async function noteIdsOnFile(): Promise<string[]> {
  const text = await readFile(join(shared(), "notes.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { kind: string; id?: string })
    .filter((record) => record.kind === "note")
    .map((record) => record.id ?? "");
}

const removeCopy = { cmd: "mirror-remove", args: { linkId: LINK, identityId: ME, sessionIds: [SID], known: [] } };
const unlinkAll = { cmd: "mirror-unlink", args: { linkId: LINK, identityId: ME, known: [] } };

function comment(identityId: string, about = SID): Record<string, unknown> {
  return { identityId, workspaceId: WS, about, link: LINK, text: "在途的一条", anchor: ANCHOR };
}

describe("副本不在了、或正被删：谁写的评论都在锁里拒", { skip: POSIX_ONLY }, () => {
  beforeEach(setup);

  test("主人在副本删掉之后才发到：unaddressable，文件里不多一条", async () => {
    await pushCopy(SID);
    assert.equal((await runHelper(removeCopy.cmd, removeCopy.args)).ok, true);
    assert.equal((await runHelper("comment-post", comment(ME))).error, "unaddressable");
    assert.deepEqual(await noteIdsOnFile(), []);
  });

  test("主人的评论锁外看时副本还在，进锁前副本刚被删（mirror-remove）：拒", async () => {
    await pushCopy(SID);
    const raced = await runHelper("comment-post", comment(ME), "", removeCopy);
    assert.equal(raced.error, "unaddressable");
    assert.deepEqual(await noteIdsOnFile(), []);
    assert.equal((await runHelper("mirror-state", { linkId: LINK })).ok, true, "the removal itself went through");
  });

  test("主人的评论进锁前整个关联刚被删（mirror-unlink）：拒；队友同样", async () => {
    await pushCopy(SID);
    assert.equal((await runHelper("comment-post", comment(ME), "", unlinkAll)).error, "unaddressable");
    assert.deepEqual(await noteIdsOnFile(), []);
    await setup();
    await pushCopy(SID);
    assert.equal((await runHelper("comment-post", comment(SAM), "", unlinkAll)).error, "unaddressable");
    assert.deepEqual(await noteIdsOnFile(), []);
  });

  test("对照：主人的评论早于副本传上来照常落下；删过又重新传上来的照常能写", async () => {
    const early = await runHelper("comment-post", comment(ME, NEVER_UPLOADED));
    assert.equal(early.ok, true, String(early.error));
    await pushCopy(SID);
    assert.equal((await runHelper(removeCopy.cmd, removeCopy.args)).ok, true);
    await pushCopy(SID);
    const again = await runHelper("comment-post", comment(ME));
    assert.equal(again.ok, true, String(again.error));
    const teammate = await runHelper("comment-post", comment(SAM));
    assert.equal(teammate.ok, true, String(teammate.error));
    assert.equal((await noteIdsOnFile()).length, 3);
  });
});
