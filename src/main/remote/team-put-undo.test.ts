/**
 * team-put 失败或被拒时只撤它自己这一次真改过的：别的进程在这期间做成的发邀请、撤回、登记（与 authorized_keys 里那一行）都留着。
 * 交错是定死的：包装在指定的那一步停下、写一个 paused，测试在这时跑另一条命令到成功，再写 go 让它接着走（写不进去的那一步照样失败）。
 * HOME 恒为 TMPDIR 下新建的临时目录，直接调真的助手。
 */
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";
import { NO_PERMISSION_BITS, NO_SYMLINKS } from "../../shared/test-env.test-util.ts";

const WRAPPER = String.raw`import builtins, errno, os, sys, time
helper = sys.argv[1]
fails = {}
for part in [each for each in os.environ.get("FAIL_REPLACE", "").split(",") if each]:
    name, _, nth = part.partition("#")
    fails[name] = int(nth or "1")
seen = {}
pause = os.environ.get("PAUSE_AT", "")
pause_dir = os.environ.get("PAUSE_DIR", "")
held = []
def hold():
    held.append(1)
    with open(os.path.join(pause_dir, "paused"), "w") as handle:
        handle.write("1")
    deadline = time.time() + 60
    while not os.path.exists(os.path.join(pause_dir, "go")) and os.path.isdir(pause_dir) and time.time() < deadline:
        time.sleep(0.01)
real_replace = os.replace
def replace(src, dst, *args, **kwargs):
    name = os.path.basename(str(dst))
    if pause == "replace:" + name and not held:
        hold()
    seen[name] = seen.get(name, 0) + 1
    if fails.get(name) == seen[name]:
        raise OSError(errno.ENOSPC, "No space left on device", str(dst))
    return real_replace(src, dst, *args, **kwargs)
os.replace = replace
real_open = builtins.open
def opener(file, mode="r", *args, **kwargs):
    if pause.startswith("open:") and not held and isinstance(file, str) and os.path.basename(file) == pause[5:] and mode == "r":
        hold()
    return real_open(file, mode, *args, **kwargs)
builtins.open = opener
real_os_open = os.open
os_pause, _, os_nth = pause[7:].partition("#") if pause.startswith("osopen:") else ("", "", "")
os_seen = []
def os_opener(path, flags, *args, **kwargs):
    if os_pause and not held and os.path.basename(str(path)) == os_pause:
        os_seen.append(1)
        if len(os_seen) == int(os_nth or "1"):
            hold()
    return real_os_open(path, flags, *args, **kwargs)
os.open = os_opener
same_ino = os.environ.get("SAME_INO", "")
class SameIno:
    def __init__(self, info):
        self.info = info
    def __getattr__(self, name):
        return 1 if name == "st_ino" else getattr(self.info, name)
real_lstat = os.lstat
def lstat(path, *args, **kwargs):
    info = real_lstat(path, *args, **kwargs)
    return SameIno(info) if same_ino and os.path.basename(str(path)) == same_ino else info
os.lstat = lstat
sys.argv = [helper] + sys.argv[2:]
with real_open(helper, "r", encoding="utf-8") as handle:
    source = handle.read()
exec(compile(source, helper, "exec"), {"__name__": "__main__", "__file__": helper})
`;

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);

function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function ed25519(seed: number): string {
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(Buffer.alloc(32, seed))]).toString("base64")}`;
}

const ALEX_KEY = ed25519(1);
const SAM_KEY = ed25519(2);
const WINNER_KEY = ed25519(3);
const NEWCOMER_KEY = ed25519(4);
const INVITE_KEY = ed25519(9);
const SECOND_INVITE_KEY = ed25519(10);

interface Reply {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

interface Invite {
  id: string;
  key: string;
  state: string;
  by?: string;
}

let root = "";
let home = "";
let helperPath = "";
let wrapperPath = "";
const roots: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(realpathSync(tmpdir()), "orbita-team-undo-"));
  roots.push(root);
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  wrapperPath = join(root, "wrapper.py");
  assert.ok(home.startsWith(realpathSync(tmpdir())), home);
  await mkdir(join(home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(home, ".ssh", "authorized_keys"), `${ALEX_KEY} alex\n${SAM_KEY} sam\n`, { mode: 0o600 });
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
  await writeFile(wrapperPath, WRAPPER, "utf8");
});

after(async () => {
  for (const each of roots) await rm(each, { recursive: true, force: true });
});

function spawnHelper(argv: string[], stdin: string, env: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [wrapperPath, helperPath, ...argv], { env: { PATH: "/usr/bin:/bin", HOME: home, ...env } });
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
    child.stdin.end(stdin);
  });
}

function run(cmd: string, args: Record<string, unknown>, env: Record<string, string> = {}): Promise<Reply> {
  return spawnHelper(["--stdin"], `${JSON.stringify({ cmd, args })}\n`, env);
}

function enrol(inviteId: string, key: string, env: Record<string, string> = {}): Promise<Reply> {
  return spawnHelper(["--enrol", inviteId], `${key}\n`, env);
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data ?? {};
}

const shared = (): string => join(home, ".orbita-shared");
const authorized = (): Promise<string> => readFile(join(home, ".ssh", "authorized_keys"), "utf8");

async function invites(): Promise<Invite[]> {
  return (JSON.parse(await readFile(join(shared(), "invites.json"), "utf8")) as { invites: Invite[] }).invites;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** Alex（管理员）与 Sam，一份团队记录，一份开着的邀请（临时钥 INVITE_KEY）；回团队记录与邀请 id */
async function teamWithInvite(): Promise<{ record: Record<string, unknown>; inviteId: string }> {
  ok(await run("name-set", { identityId: ALEX, name: "Alex", keys: [ALEX_KEY] }));
  ok(await run("name-set", { identityId: SAM, name: "Sam", keys: [SAM_KEY] }));
  const record = ok(await run("team-get", { identityId: ALEX, keys: [ALEX_KEY], seedName: "lab" }))["team"] as Record<string, unknown>;
  const made = ok(await run("invite-create", { identityId: ALEX, key: INVITE_KEY }));
  return { record, inviteId: (made["invite"] as { id: string }).id };
}

/** 起一条在 pauseAt 停下的 team-put；回它的结果与「接着走」 */
async function pausedTeamPut(args: Record<string, unknown>, pauseAt: string, failAt: string, env: Record<string, string> = {}): Promise<{ done: Promise<Reply>; go: () => Promise<void> }> {
  const pauseDir = join(root, `pause-${String(Date.now())}-${String(Math.random()).slice(2)}`);
  await mkdir(pauseDir);
  const done = run("team-put", args, { ...env, PAUSE_AT: pauseAt, PAUSE_DIR: pauseDir, FAIL_REPLACE: failAt });
  const deadline = Date.now() + 30_000;
  let settled = false;
  void done.finally(() => (settled = true));
  while (!(await exists(join(pauseDir, "paused")))) {
    if (settled) assert.fail(`team-put finished without reaching ${pauseAt}: ${JSON.stringify(await done)}`);
    if (Date.now() > deadline) assert.fail(`team-put never reached ${pauseAt}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { done, go: () => writeFile(join(pauseDir, "go"), "1") };
}

function usedFact(key: string, loser: string): Record<string, unknown> {
  return { key, state: "used", expiresAt: Date.now() + 3_600_000, uses: [{ by: WINNER_KEY, at: 1, added: true }, { by: loser, at: 2, added: true }] };
}

describe("助手：team-put 写不进去时，别的进程这期间做成的邀请改动都留着", { skip: POSIX_ONLY }, () => {
  test("停在写 team.json 之前，另一进程发了第二份邀请：team-put 失败，第二份邀请与它的临时钥那一行还在；自己改过的（抢输的 Sam、tied）换回", async () => {
    const { record, inviteId } = await teamWithInvite();
    const put = await pausedTeamPut({ identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] }, "replace:team.json", "team.json");
    const second = ok(await run("invite-create", { identityId: ALEX, key: SECOND_INVITE_KEY }));
    await put.go();
    const reply = await put.done;
    assert.equal(reply.ok, false, JSON.stringify(reply));
    const now = await invites();
    const secondId = (second["invite"] as { id: string }).id;
    assert.equal(now.find((each) => each.id === secondId)?.state, "open", "the other process's invitation survives");
    assert.equal(now.find((each) => each.id === inviteId)?.state, "open", "this command's own change (tied) is undone");
    const keys = await authorized();
    assert.ok(keys.includes(SECOND_INVITE_KEY), "the other invitation's line survives");
    assert.ok(keys.includes(SAM_KEY), "Sam's key, removed by this command, is back");
    assert.ok(keys.includes(INVITE_KEY));
    const people = JSON.parse(await readFile(join(shared(), "people.json"), "utf8")) as { people: { id: string }[] };
    assert.deepEqual(people.people.map((each) => each.id).sort(), [ALEX, SAM]);
    assert.equal(await exists(join(shared(), "removed.json")), false, "Sam's removal record, made by this command, is gone again");
  });

  test("重来一次（第二次调用，什么都不弄坏）：照常移走 Sam，另一进程的邀请仍然开着", async () => {
    const { record } = await teamWithInvite();
    const put = await pausedTeamPut({ identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] }, "replace:team.json", "team.json");
    const second = ok(await run("invite-create", { identityId: ALEX, key: SECOND_INVITE_KEY }));
    await put.go();
    assert.equal((await put.done).ok, false);
    const out = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] }));
    assert.deepEqual((out["team"] as { members: { id: string }[] }).members.map((each) => each.id), [ALEX]);
    assert.ok(!(await authorized()).includes(SAM_KEY));
    assert.equal((await invites()).find((each) => each.id === (second["invite"] as { id: string }).id)?.state, "open");
    assert.ok((await authorized()).includes(SECOND_INVITE_KEY));
  });

  test("这期间另一进程撤回了邀请：team-put 失败后它仍是 withdrawn，临时钥那一行不回来", async () => {
    const { record, inviteId } = await teamWithInvite();
    const put = await pausedTeamPut({ identityId: SAM, keys: [SAM_KEY], team: record }, "replace:team.json", "team.json");
    ok(await run("invite-withdraw", { identityId: ALEX, inviteId }));
    await put.go();
    assert.equal((await put.done).ok, false);
    assert.equal((await invites()).find((each) => each.id === inviteId)?.state, "withdrawn");
    assert.ok(!(await authorized()).includes(INVITE_KEY));
  });

  test("team-put 改过的那份邀请（记成 tied），这期间又被另一进程撤回：失败后仍是 withdrawn，不换回 open、行不回来", async () => {
    const { record, inviteId } = await teamWithInvite();
    const put = await pausedTeamPut({ identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] }, "replace:team.json", "team.json");
    assert.equal((await invites()).find((each) => each.id === inviteId)?.state, "tied");
    ok(await run("invite-withdraw", { identityId: ALEX, inviteId }));
    await put.go();
    assert.equal((await put.done).ok, false);
    assert.equal((await invites()).find((each) => each.id === inviteId)?.state, "withdrawn");
    assert.ok(!(await authorized()).includes(INVITE_KEY));
    assert.ok((await authorized()).includes(SAM_KEY), "this command's own key removal is still undone");
  });

  test("这期间有人拿邀请登记了：team-put 失败后登记的钥还在，邀请仍是 used", async () => {
    const { record, inviteId } = await teamWithInvite();
    const put = await pausedTeamPut({ identityId: SAM, keys: [SAM_KEY], team: record }, "replace:team.json", "team.json");
    assert.equal(ok(await enrol(inviteId, NEWCOMER_KEY))["enrolled"], true);
    await put.go();
    assert.equal((await put.done).ok, false);
    const keys = await authorized();
    assert.ok(keys.includes(NEWCOMER_KEY), "the enrolled key survives");
    assert.ok(!keys.includes(INVITE_KEY));
    assert.equal((await invites()).find((each) => each.id === inviteId)?.state, "used");
  });

  test("team-put 补上的一把钥、这期间又被人拿邀请登记了同一把（登记命令见它已在、不再加行）：失败后那一行留着", async () => {
    const { record, inviteId } = await teamWithInvite();
    await writeFile(join(home, ".ssh", "authorized_keys"), (await authorized()).split("\n").filter((each) => !each.startsWith(SAM_KEY)).join("\n"));
    const put = await pausedTeamPut({ identityId: ALEX, keys: [ALEX_KEY], team: record }, "replace:team.json", "team.json");
    assert.ok((await authorized()).includes(SAM_KEY), "team-put put Sam's key back before it stopped");
    const enrolled = ok(await enrol(inviteId, SAM_KEY));
    assert.equal(enrolled["added"], false);
    await put.go();
    assert.equal((await put.done).ok, false);
    assert.ok((await authorized()).includes(SAM_KEY), "the key the enrolment counts on stays");
    assert.equal((await invites()).find((each) => each.id === inviteId)?.state, "used");
  });

  test("对照：同样补上的钥、这期间没人登记：失败后那一行撤掉（这一次加的，撤）", async () => {
    const { record } = await teamWithInvite();
    await writeFile(join(home, ".ssh", "authorized_keys"), (await authorized()).split("\n").filter((each) => !each.startsWith(SAM_KEY)).join("\n"));
    const before = await authorized();
    const reply = await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record }, { FAIL_REPLACE: "team.json" });
    assert.equal(reply.ok, false);
    assert.equal(await authorized(), before);
  });

  test("还没改任何东西就被拒（other-team）：这期间的登记一点不动，什么都不换回", async () => {
    const { record, inviteId } = await teamWithInvite();
    const id = String(record["id"]);
    const other = { ...record, id: id.slice(0, -1) + (id.endsWith("0") ? "1" : "0") };
    const put = await pausedTeamPut({ identityId: ALEX, keys: [ALEX_KEY], team: other }, "open:team.json", "");
    assert.equal(ok(await enrol(inviteId, NEWCOMER_KEY))["enrolled"], true);
    const afterEnrol = { keys: await authorized(), invites: await readFile(join(shared(), "invites.json"), "utf8") };
    await put.go();
    const reply = await put.done;
    assert.equal(reply.error?.code, "other-team", JSON.stringify(reply));
    assert.equal(await authorized(), afterEnrol.keys);
    assert.equal(await readFile(join(shared(), "invites.json"), "utf8"), afterEnrol.invites);
  });

  test("换回本身也写不进去：回执点名留在半截的文件（people.json），不吞掉", async () => {
    const { record } = await teamWithInvite();
    const reply = await run(
      "team-put",
      { identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] },
      { FAIL_REPLACE: "team.json#1,people.json#2" },
    );
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.match(reply.error?.message ?? "", /half-changed: [^(]*people\.json/);
    assert.doesNotMatch(reply.error?.message ?? "", /half-changed: [^(]*authorized_keys/, "the files that were put back are not named");
    assert.ok((await authorized()).includes(SAM_KEY));
  });
});

describe("助手：换回 invites.json 失败时，临时钥那一行不单独回来", { skip: POSIX_ONLY }, () => {
  test("别处撤回的事实让这台撤回了邀请、删了行；写 team.json 与换回 invites.json 都失败：回执点名 invites.json，邀请仍关着，行也不回来", async () => {
    const { record, inviteId } = await teamWithInvite();
    const reply = await run(
      "team-put",
      { identityId: SAM, keys: [SAM_KEY], team: record, closedInvites: [{ key: INVITE_KEY, state: "withdrawn", expiresAt: Date.now() + 3_600_000, uses: [] }] },
      { FAIL_REPLACE: "team.json#1,invites.json#2" },
    );
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.match(reply.error?.message ?? "", /half-changed: [^(]*invites\.json/);
    assert.equal((await invites()).find((each) => each.id === inviteId)?.state, "withdrawn");
    assert.ok(!(await authorized()).includes(INVITE_KEY), "no enrolment line without an open invitation");
  });
});

describe("助手：team_locked 改写 people.json 时认不出的条目与顶层别的键原样留着", { skip: POSIX_ONLY }, () => {
  test("3 个对象 + 4 个不是对象的条目 + v / note / future：team-get、team-put 之后一个不少", async () => {
    const odd: unknown[] = ["一个字符串", 42, null, [1, 2]];
    await mkdir(shared(), { recursive: true });
    const people = [
      { id: ALEX, name: "Alex", createdAt: 1, updatedAt: 1, keys: [ALEX_KEY], future: { kept: true } },
      { id: SAM, name: "Sam", createdAt: 1, updatedAt: 1, keys: [SAM_KEY] },
      { id: "not-a-person", name: "?" },
    ];
    await writeFile(join(shared(), "people.json"), JSON.stringify({ v: 7, people: [...people, ...odd], note: "别的键", future: [1] }), "utf8");
    const record = ok(await run("team-get", { identityId: ALEX, keys: [ALEX_KEY], seedName: "lab" }))["team"] as Record<string, unknown>;
    const check = async (why: string): Promise<void> => {
      const now = JSON.parse(await readFile(join(shared(), "people.json"), "utf8")) as Record<string, unknown> & { people: unknown[] };
      assert.equal(now["v"], 7, why);
      assert.equal(now["note"], "别的键", why);
      assert.deepEqual(now["future"], [1], why);
      for (const each of [...odd, people[2]]) assert.ok(now.people.some((one) => JSON.stringify(one) === JSON.stringify(each)), `${why}: ${JSON.stringify(each)}`);
      assert.deepEqual((now.people.find((one) => (one as { id?: string }).id === ALEX) as { future?: unknown }).future, { kept: true }, why);
    };
    await check("team-get");
    ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record }));
    await check("team-put");
  });
});

describe("助手：撤回时要放回的钥这期间已经在了，不再放第二行", { skip: POSIX_ONLY }, () => {
  const lines = async (key: string): Promise<string[]> => (await authorized()).split("\n").filter((each) => each.includes(key));

  test("team-put 删了 Sam 那一行；这期间 Sam 拿第二份邀请用同一把钥登记（又加了一行）：失败后 Sam 的钥只有一行", async () => {
    const { record } = await teamWithInvite();
    const second = (ok(await run("invite-create", { identityId: ALEX, key: SECOND_INVITE_KEY }))["invite"] as { id: string }).id;
    const put = await pausedTeamPut({ identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] }, "replace:team.json", "team.json");
    assert.deepEqual(await lines(SAM_KEY), [], "team-put removed Sam's line before it stopped");
    assert.equal(ok(await enrol(second, SAM_KEY))["enrolled"], true);
    await put.go();
    assert.equal((await put.done).ok, false);
    assert.equal((await lines(SAM_KEY)).length, 1, await authorized());
  });

  // 登记命令不收邀请的临时钥（an invitation key cannot be enrolled），那一整行只能是助手之外写进来的：测试在停下时直接追加
  test("要放回的是邀请的受限那一行，这期间同一把钥已经作为不受限的整行在了：失败后只有那一整行，受限行不回来", async () => {
    const { record, inviteId } = await teamWithInvite();
    const withdrawn = { key: INVITE_KEY, state: "withdrawn", expiresAt: Date.now() + 3_600_000, uses: [] };
    const put = await pausedTeamPut({ identityId: SAM, keys: [SAM_KEY], team: record, closedInvites: [withdrawn] }, "replace:team.json", "team.json");
    assert.deepEqual(await lines(INVITE_KEY), [], "team-put dropped the invitation's line before it stopped");
    await writeFile(join(home, ".ssh", "authorized_keys"), `${await authorized()}${INVITE_KEY} added-meanwhile\n`);
    await put.go();
    assert.equal((await put.done).ok, false);
    assert.equal((await invites()).find((each) => each.id === inviteId)?.state, "open", "this command's withdrawal is undone");
    const now = await lines(INVITE_KEY);
    assert.equal(now.length, 1, await authorized());
    assert.ok(now[0]?.startsWith(INVITE_KEY), `the full enrolled line stays, not the restricted one: ${String(now[0])}`);
  });
});

describe("助手：team-put 做成了、移走了一个人：他的头像文件跟着删", { skip: POSIX_ONLY }, () => {
  function png(seed: number): Buffer {
    const bytes = Buffer.alloc(64, seed);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
    return bytes;
  }

  test("Sam 有头像；team-put 移走 Sam 成功：pictures/<Sam> 不在了。写不进去的那一次：头像还在", async () => {
    const { record } = await teamWithInvite();
    ok(await run("picture-set", { identityId: SAM, data: png(3).toString("base64") }));
    const file = join(shared(), "pictures", SAM);
    assert.equal(await exists(file), true);
    const args = { identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] };
    assert.equal((await run("team-put", args, { FAIL_REPLACE: "team.json" })).ok, false);
    assert.equal(await exists(file), true, "a failed team-put keeps the picture");
    const out = ok(await run("team-put", args));
    assert.deepEqual((out["team"] as { members: { id: string }[] }).members.map((each) => each.id), [ALEX]);
    assert.equal(await exists(file), false, "a successful removal deletes the picture");
  });
});

/** invites.json 读不出的两种样子：解不开的 JSON、指到不存在处的软链 */
const BROKEN_INVITES: readonly ["坏 JSON" | "悬空软链", (path: string) => Promise<void>][] = [
  ["坏 JSON", (path) => writeFile(path, '{"invites": [', "utf8")],
  ["悬空软链", async (path) => {
    await rm(path, { force: true });
    await symlink(join(dirname(path), "nowhere", "invites.json"), path);
  }],
];

describe("助手：撤回 team-put 加的登录行时 invites.json 读不出", { skip: POSIX_ONLY || NO_SYMLINKS }, () => {
  const samLines = async (): Promise<number> => (await authorized()).split("\n").filter((each) => each.startsWith(SAM_KEY)).length;
  const dropSamLine = async (): Promise<void> => {
    await writeFile(join(home, ".ssh", "authorized_keys"), (await authorized()).split("\n").filter((each) => !each.startsWith(SAM_KEY)).join("\n"));
  };

  for (const [form, breakIt] of BROKEN_INVITES) {
    test(`前提：invites.json 读不出（${form}）时谁也登记不了，authorized_keys 不动；修好后照常登记`, async () => {
      const { inviteId } = await teamWithInvite();
      const invitesJson = join(shared(), "invites.json");
      const saved = await readFile(invitesJson, "utf8");
      const before = await authorized();
      await breakIt(invitesJson);
      const reply = await enrol(inviteId, NEWCOMER_KEY);
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(reply.error?.code, "unreadable-file", JSON.stringify(reply));
      assert.equal(await authorized(), before);
      await rm(invitesJson);
      await writeFile(invitesJson, saved, "utf8");
      assert.equal(ok(await enrol(inviteId, NEWCOMER_KEY))["enrolled"], true);
      assert.ok((await authorized()).includes(NEWCOMER_KEY.split(" ")[1] ?? NEWCOMER_KEY), "a repaired invites.json lets the invite enrol");
    });

    test(`一开始就读不出（${form}）：写 team.json 失败，这一次补上的 Sam 那一行撤掉，不报半截；再来一次（不弄坏）照常补上`, async () => {
      const { record } = await teamWithInvite();
      await dropSamLine();
      const invitesJson = join(shared(), "invites.json");
      await breakIt(invitesJson);
      const broken = await lstat(invitesJson);
      const args = { identityId: ALEX, keys: [ALEX_KEY], team: record };
      const reply = await run("team-put", args, { FAIL_REPLACE: "team.json" });
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.doesNotMatch(reply.error?.message ?? "", /half-changed/, JSON.stringify(reply));
      assert.equal(await samLines(), 0, "the login line this command added is gone again");
      assert.equal((await lstat(invitesJson)).isSymbolicLink(), broken.isSymbolicLink(), "invites.json is left as it was");
      ok(await run("team-put", args));
      assert.equal(await samLines(), 1, "a run that succeeds puts Sam's line in");
    });

    test(`中途才读不出（${form}，停在写 team.json 之前弄坏）：这一次补上的那一行照样撤掉，回执报半截、点名 invites.json 与 authorized_keys；修好后再来一次照常`, async () => {
      const { record } = await teamWithInvite();
      await dropSamLine();
      const invitesJson = join(shared(), "invites.json");
      const saved = await readFile(invitesJson, "utf8");
      const args = { identityId: ALEX, keys: [ALEX_KEY], team: record };
      const put = await pausedTeamPut(args, "replace:team.json", "team.json");
      assert.equal(await samLines(), 1, "team-put added Sam's line before it stopped");
      await breakIt(invitesJson);
      await put.go();
      const reply = await put.done;
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.match(reply.error?.message ?? "", /^left half-changed: [^(]*invites\.json/, JSON.stringify(reply));
      assert.match(reply.error?.message ?? "", /^left half-changed: [^(]*authorized_keys/, JSON.stringify(reply));
      assert.equal(await samLines(), 0, "no login line is left that nobody accounts for");
      await rm(invitesJson);
      await writeFile(invitesJson, saved, "utf8");
      ok(await run("team-put", args));
      assert.equal(await samLines(), 1);
    });
  }
});

describe("助手：撤回 team-put 加的登录行与登记命令交错，撤掉的不比回执说的多", { skip: POSIX_ONLY || NO_SYMLINKS }, () => {
  const samLines = async (): Promise<number> => (await authorized()).split("\n").filter((each) => each.startsWith(SAM_KEY)).length;
  const dropSamLine = async (): Promise<void> => {
    await writeFile(join(home, ".ssh", "authorized_keys"), (await authorized()).split("\n").filter((each) => !each.startsWith(SAM_KEY)).join("\n"));
  };

  test("登记命令已经拿着 invites.lock、还没看 authorized_keys 时 team-put 开始并补上 Sam 那一行，登记见它已在、不再加；team-put 失败后那一行留着", async () => {
    const { record, inviteId } = await teamWithInvite();
    await dropSamLine();
    const pauseDir = join(root, "pause-enrol");
    await mkdir(pauseDir);
    // 第一次是启动时收拾邀请（不拿锁）读它，第二次是登记本身持着 invites.lock 改写它
    const enrolled = enrol(inviteId, SAM_KEY, { PAUSE_AT: "osopen:authorized_keys#2", PAUSE_DIR: pauseDir });
    const deadline = Date.now() + 30_000;
    while (!(await exists(join(pauseDir, "paused")))) {
      if (Date.now() > deadline) assert.fail("enrol never reached authorized_keys");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const put = run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record }, { FAIL_REPLACE: "team.json" });
    while ((await samLines()) === 0) {
      if (Date.now() > deadline) assert.fail("team-put never added Sam's line");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await writeFile(join(pauseDir, "go"), "1");
    const done = ok(await enrolled);
    assert.equal(done["added"], false, "the enrolment found the line team-put had just added");
    const reply = await put;
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(await samLines(), 1, "the line the enrolment counts on stays");
    assert.equal((await invites()).find((each) => each.id === inviteId)?.state, "used");
  });

  for (const [form, breakIt] of BROKEN_INVITES) {
    test(`invites.json 一开始读不出（${form}），中途好过、有人登记了同一把钥、又坏了：那一行照样撤掉，回执报半截、点名 invites.json 与 authorized_keys`, async () => {
      const { record, inviteId } = await teamWithInvite();
      await dropSamLine();
      const invitesJson = join(shared(), "invites.json");
      const saved = await readFile(invitesJson, "utf8");
      await breakIt(invitesJson);
      const put = await pausedTeamPut({ identityId: ALEX, keys: [ALEX_KEY], team: record }, "replace:team.json", "team.json");
      assert.equal(await samLines(), 1, "team-put added Sam's line before it stopped");
      await rm(invitesJson);
      await writeFile(invitesJson, saved, "utf8");
      assert.equal(ok(await enrol(inviteId, SAM_KEY))["added"], false);
      await breakIt(invitesJson);
      await put.go();
      const reply = await put.done;
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.match(reply.error?.message ?? "", /^left half-changed: [^(]*invites\.json/, JSON.stringify(reply));
      assert.match(reply.error?.message ?? "", /^left half-changed: [^(]*authorized_keys/, JSON.stringify(reply));
    });
  }

  test("同上，坏了又好、又坏的那份恰好拿回原来的 inode 号（原件删了号空出来）：只凭 ctime 也认得出换过，照样报半截", async () => {
    const { record, inviteId } = await teamWithInvite();
    await dropSamLine();
    const invitesJson = join(shared(), "invites.json");
    const saved = await readFile(invitesJson, "utf8");
    await writeFile(invitesJson, '{"invites": [', "utf8");
    const put = await pausedTeamPut({ identityId: ALEX, keys: [ALEX_KEY], team: record }, "replace:team.json", "team.json", { SAME_INO: "invites.json" });
    await rm(invitesJson);
    await writeFile(invitesJson, saved, "utf8");
    assert.equal(ok(await enrol(inviteId, SAM_KEY))["added"], false);
    await writeFile(invitesJson, '{"invites": [', "utf8");
    await put.go();
    const reply = await put.done;
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.match(reply.error?.message ?? "", /^left half-changed: [^(]*invites\.json[^(]*authorized_keys/, JSON.stringify(reply));
  });
});

describe("助手：撤回时 invites.lock 拿不到", { skip: POSIX_ONLY }, () => {
  test("停在写 team.json 之前、invites.lock 换成一个文件夹：钥那一行撤不了，回执点名 authorized_keys（与 invites.json），不吞掉；换回之后再来一次照常", async () => {
    const { record } = await teamWithInvite();
    await writeFile(join(home, ".ssh", "authorized_keys"), (await authorized()).split("\n").filter((each) => !each.startsWith(SAM_KEY)).join("\n"));
    const args = { identityId: ALEX, keys: [ALEX_KEY], team: record };
    const put = await pausedTeamPut(args, "replace:team.json", "team.json");
    const lock = join(shared(), "invites.lock");
    await rm(lock, { force: true });
    await mkdir(lock);
    await put.go();
    const reply = await put.done;
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.match(reply.error?.message ?? "", /^left half-changed: [^(]*authorized_keys/, JSON.stringify(reply));
    await rm(lock, { recursive: true });
    ok(await run("team-put", args));
  });
});

describe("助手：撤回只留这一次进行当中别人登记的同一把钥，早先登记过的不算", { skip: POSIX_ONLY }, () => {
  test("Sam 早先拿邀请登记过（邀请记着 used、by = Sam 的钥），后来那一行被删（移出后换身份再加入）；team-put 补上它又失败：那一行撤掉", async () => {
    const { record, inviteId } = await teamWithInvite();
    const enrolled = ok(await enrol(inviteId, SAM_KEY));
    assert.equal(enrolled["added"], false);
    assert.equal((await invites()).find((each) => each.id === inviteId)?.by, SAM_KEY);
    await writeFile(join(home, ".ssh", "authorized_keys"), (await authorized()).split("\n").filter((each) => !each.startsWith(SAM_KEY)).join("\n"));
    const before = await authorized();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reply = await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record }, { FAIL_REPLACE: "team.json" });
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(await authorized(), before, "the line this command added is undone; the old enrolment does not keep it");
  });
});

describe("助手：整份写 JSON 时换不上去，不留 .tmp-<pid>", { skip: POSIX_ONLY }, () => {
  /** 一棵目录下所有名字里带 .tmp- 的 */
  async function temps(dir: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (at: string): Promise<void> => {
      for (const entry of await readdir(at, { withFileTypes: true })) {
        if (entry.name.includes(".tmp-")) out.push(join(at, entry.name));
        if (entry.isDirectory()) await walk(join(at, entry.name));
      }
    };
    await walk(dir);
    return out;
  }

  test("people.json（write_json_file）与 link.json（write_private_json）：两次换不上都失败、原件不动、没有临时文件；不再注入时照常写成", async () => {
    ok(await run("name-set", { identityId: ALEX, name: "Alex", keys: [ALEX_KEY] }));
    const people = await readFile(join(shared(), "people.json"), "utf8");
    for (const _round of [1, 2]) {
      const reply = await run("name-set", { identityId: SAM, name: "Sam", keys: [SAM_KEY] }, { FAIL_REPLACE: "people.json" });
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(await readFile(join(shared(), "people.json"), "utf8"), people);
      assert.deepEqual(await temps(shared()), []);
    }
    ok(await run("name-set", { identityId: SAM, name: "Sam", keys: [SAM_KEY] }));
    const dir = join(home, "ws");
    await mkdir(dir, { recursive: true });
    const ws = ok(await run("workspace-add", { identityId: ALEX, dir, name: "ws" }))["id"] as string;
    const link = { identityId: ALEX, linkId: "lk-0123456789abcdef", cloudWorkspaceId: ws };
    for (const _round of [1, 2]) {
      const reply = await run("mirror-link", link, { FAIL_REPLACE: "link.json" });
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.deepEqual(await temps(shared()), []);
    }
    assert.equal(ok(await run("mirror-link", link))["created"], true);
  });
});

describe("助手：移除一个人时 authorized_keys 写不进去，不当成做成了", { skip: POSIX_ONLY }, () => {
  async function sshTemps(): Promise<string[]> {
    return (await readdir(join(home, ".ssh"))).filter((name) => name.includes(".tmp-"));
  }

  const faults: { what: string; env: Record<string, string>; arrange?: () => Promise<() => Promise<void>> }[] = [
    { what: "换上新的那一下失败", env: { FAIL_REPLACE: "authorized_keys" } },
    {
      what: "那里是个文件夹",
      env: {},
      arrange: async () => {
        const path = join(home, ".ssh", "authorized_keys");
        const saved = await readFile(path, "utf8");
        await rm(path);
        await mkdir(path);
        return async () => {
          await rm(path, { recursive: true });
          await writeFile(path, saved, { mode: 0o600 });
        };
      },
    },
  ];

  for (const fault of faults) {
    test(`${fault.what}：移除 Sam 与随后的 team-put 都回 halfChanged 点名 authorized_keys，Sam 那一行照实还在、没有临时文件；好了之后普通的一次 team-put 删掉那一行、不再带`, async () => {
      const { record } = await teamWithInvite();
      const repair = fault.arrange === undefined ? null : await fault.arrange();
      const edited = ok(await run("team-edit", { identityId: ALEX, keys: [ALEX_KEY], edit: { kind: "remove", personId: SAM } }, fault.env));
      assert.deepEqual(edited["halfChanged"], ["~/.ssh/authorized_keys"], "the removal");
      const team = edited["team"] as Record<string, unknown>;
      assert.deepEqual((team["members"] as { id: string }[]).map((each) => each.id), [ALEX]);
      const again = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team }, fault.env));
      assert.deepEqual(again["halfChanged"], ["~/.ssh/authorized_keys"], "the second call");
      if (repair === null) assert.ok((await authorized()).includes(SAM_KEY), "Sam's line is still there, as the receipt says");
      assert.deepEqual(await sshTemps(), []);
      if (repair !== null) await repair();
      const healed = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: again["team"] }));
      assert.equal("halfChanged" in healed, false);
      assert.ok(!(await authorized()).includes(SAM_KEY), "the ordinary sync removes the line");
    });
  }

  test("抢输了、登记了钥却没进名册的那一位：删他那一行写不进去时 team-put 回 halfChanged，那一行照实还在；好了之后照常删掉", async () => {
    const { record, inviteId } = await teamWithInvite();
    assert.equal(ok(await enrol(inviteId, NEWCOMER_KEY))["enrolled"], true);
    const args = { identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, NEWCOMER_KEY)] };
    for (const round of [1, 2]) {
      const out = ok(await run("team-put", args, { FAIL_REPLACE: "authorized_keys" }));
      assert.deepEqual(out["halfChanged"], ["~/.ssh/authorized_keys"], `call ${String(round)}`);
      assert.ok((await authorized()).includes(NEWCOMER_KEY));
    }
    const healed = ok(await run("team-put", args));
    assert.equal("halfChanged" in healed, false);
    assert.ok(!(await authorized()).includes(NEWCOMER_KEY));
  });

  test(".ssh 是 0500（换不上新的那份）：移除 Sam 与随后的 team-put 都回 halfChanged，Sam 那一行照实还在；改回 0700 后普通的一次 team-put 删掉那一行、不再带", { skip: NO_PERMISSION_BITS }, async () => {
    await teamWithInvite();
    const ssh = join(home, ".ssh");
    await chmod(ssh, 0o500);
    let team: unknown;
    try {
      const edited = ok(await run("team-edit", { identityId: ALEX, keys: [ALEX_KEY], edit: { kind: "remove", personId: SAM } }));
      assert.deepEqual(edited["halfChanged"], ["~/.ssh/authorized_keys"], "the removal");
      const again = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: edited["team"] }));
      assert.deepEqual(again["halfChanged"], ["~/.ssh/authorized_keys"], "the second call");
      assert.ok((await authorized()).includes(SAM_KEY), "Sam's line is still there, as the receipt says");
      team = again["team"];
    } finally {
      await chmod(ssh, 0o700);
    }
    const healed = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team }));
    assert.equal("halfChanged" in healed, false);
    assert.ok(!(await authorized()).includes(SAM_KEY));
  });

  test("authorized_keys 是 0400（只读是正当的设置，.ssh 可写）：移除 Sam 换上新的那份、那一行删掉，两次都不带 halfChanged；文件仍是 0400", { skip: NO_PERMISSION_BITS }, async () => {
    await teamWithInvite();
    const path = join(home, ".ssh", "authorized_keys");
    await chmod(path, 0o400);
    const edited = ok(await run("team-edit", { identityId: ALEX, keys: [ALEX_KEY], edit: { kind: "remove", personId: SAM } }));
    assert.equal("halfChanged" in edited, false, JSON.stringify(edited["halfChanged"]));
    assert.ok(!(await authorized()).includes(SAM_KEY), "the line is gone");
    const again = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: edited["team"] }));
    assert.equal("halfChanged" in again, false, "the second call");
    assert.ok((await authorized()).includes(ALEX_KEY));
    assert.equal((await stat(path)).mode & 0o777, 0o400);
  });

  test("authorized_keys 是 0400、团队里有人的钥这里还没有（加不进去）：回 halfChanged；改回 0600 后普通的一次 team-put 加上、不再带", { skip: NO_PERMISSION_BITS }, async () => {
    const { record } = await teamWithInvite();
    const path = join(home, ".ssh", "authorized_keys");
    await writeFile(path, `${ALEX_KEY} alex\n`, { mode: 0o600 });
    await chmod(path, 0o400);
    for (const round of [1, 2]) {
      const out = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record }));
      assert.deepEqual(out["halfChanged"], ["~/.ssh/authorized_keys"], `call ${String(round)}`);
      assert.ok(!(await authorized()).includes(SAM_KEY), "Sam's key is not there, as the receipt says");
    }
    await chmod(path, 0o600);
    const healed = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record }));
    assert.equal("halfChanged" in healed, false);
    assert.ok((await authorized()).includes(SAM_KEY));
  });

  test("对照：写得进去时移除 Sam 不带 halfChanged，那一行删掉", async () => {
    await teamWithInvite();
    const edited = ok(await run("team-edit", { identityId: ALEX, keys: [ALEX_KEY], edit: { kind: "remove", personId: SAM } }));
    assert.equal("halfChanged" in edited, false);
    assert.ok(!(await authorized()).includes(SAM_KEY));
  });
});

describe("助手：临时文件 + 换上的写法，换不上时不留 .tmp-<pid>（一处：write_bytes_atomic）", { skip: POSIX_ONLY }, () => {
  test("write_bytes_atomic、write_unit、compact_notes、drop_link_comments：os.replace 失败时都抛出、原件不动、没有临时文件", async () => {
    const script = String.raw`import importlib.util, errno, json, os, sys
spec = importlib.util.spec_from_file_location("h", sys.argv[1])
h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)
home = os.path.expanduser("~")
os.makedirs(h.shared_dir(home), exist_ok=True)
notes = h.notes_path(home)
with open(notes, "w") as handle:
    handle.write(json.dumps({"kind": "note", "id": "n1", "link": "lk-0123456789abcdef", "about": "s"}) + "\n")
plain = os.path.join(home, "plain.txt")
with open(plain, "w") as handle:
    handle.write("before")
real = os.replace
def failing(src, dst, *args, **kwargs):
    raise OSError(errno.ENOSPC, "No space left on device", str(dst))
os.replace = failing
out = {}
for name, call in [("write_bytes_atomic", lambda: h.write_bytes_atomic(plain, b"after", 0o600)),
                   ("write_unit", lambda: h.write_unit(home, "[Unit]\n")),
                   ("compact_notes", lambda: h.compact_notes(home)),
                   ("drop_link_comments", lambda: h.drop_link_comments(home, "lk-0123456789abcdef", None))]:
    try:
        call()
        out[name] = "returned"
    except OSError:
        out[name] = "raised"
os.replace = real
temps = []
for root, dirs, files in os.walk(home):
    temps += [name for name in files if ".tmp-" in name]
out["temps"] = temps
out["plain"] = open(plain).read()
print(json.dumps(out))
`;
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn("python3", ["-c", script, helperPath], { env: { PATH: "/usr/bin:/bin", HOME: home } });
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", () => resolve(text.trim()));
    });
    assert.deepEqual(JSON.parse(out), { write_bytes_atomic: "raised", write_unit: "raised", compact_notes: "raised", drop_link_comments: "raised", temps: [], plain: "before" });
  });

  test("守卫：.tmp-<pid> 这种临时文件名只在那几个会清理它的写法里拼", () => {
    const owners: string[] = [];
    let current = "";
    for (const line of HELPER_SOURCE.split("\n")) {
      const head = /^def ([a-z_0-9]+)\(/.exec(line);
      if (head !== null) current = head[1] ?? "";
      if (line.includes('".tmp-" + str(os.getpid())')) owners.push(current);
    }
    assert.deepEqual(owners.sort(), ["note_wrapper", "write_bytes_atomic", "write_json_file", "write_private_json"]);
  });
});
