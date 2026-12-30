/**
 * 验收矩阵 S5：team-put 写不进去、或在改任何东西之前就拒了，撤回之前另一个进程用真的 --enrol 完成了一次登记；以及撤回本身写不进去。
 * 那次登记留着：新钥在 authorized_keys 里，邀请仍是用过的，临时钥那一行不回来。
 * 先后由一层包装定：在助手自己的函数上停（要写 team.json 的那一刻、或读 team.json 的那一刻），先落一个标记文件、等测试放行才往下走；
 * 登记在这中间跑完。写 team.json 那一笔放行后照样失败（盘满）；UNDO_FAILS 让撤回时写那份文件也失败，回执要点名它。
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { inviteKeyPair } from "./invite-keys.ts";
import { HELPER_WAIT_MS } from "./scenario-rig.test-util.ts";
import { POSIX_ONLY, makeTestRig, waitFor, type TestRig } from "./test-rig.ts";

const PAUSER = String.raw`import errno, os, sys, time
helper = sys.argv[1]
marker = os.environ["PAUSE_MARKER"]
go = os.environ["PAUSE_GO"]
at = os.environ.get("PAUSE_AT", "")
undo_fails = os.environ.get("UNDO_FAILS", "")
ns = {"__name__": "orbita_helper", "__file__": helper}
with open(helper, "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), helper, "exec"), ns)
state = {"failed": False}
def hold():
    open(marker, "w").close()
    deadline = time.time() + 60
    while not os.path.exists(go) and os.path.isdir(os.path.dirname(go)) and time.time() < deadline:
        time.sleep(0.02)
real_write = ns["write_shared_json"]
def write_shared_json(path, value):
    if at == "write-team" and os.path.basename(str(path)) == "team.json" and not state["failed"]:
        hold()
        state["failed"] = True
        raise OSError(errno.ENOSPC, "No space left on device", str(path))
    return real_write(path, value)
ns["write_shared_json"] = write_shared_json
real_read_team = ns["read_team"]
def read_team(home):
    if at == "read-team" and not state["failed"]:
        state["failed"] = True
        hold()
    return real_read_team(home)
ns["read_team"] = read_team
real_replace = os.replace
def replace(src, dst, *args, **kwargs):
    if state["failed"] and undo_fails and os.path.basename(str(dst)) == undo_fails:
        raise OSError(errno.ENOSPC, "No space left on device", str(dst))
    return real_replace(src, dst, *args, **kwargs)
os.replace = replace
sys.argv = [helper, "--stdin"]
ns["main"]()
`;

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const OTHER_TEAM = `tm-${"f".repeat(16)}`;

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

function secretOf(seed: number): Uint8Array {
  return Uint8Array.from({ length: 16 }, (_v, i) => (seed * 31 + i * 7) & 0xff);
}

const ALEX_KEY = inviteKeyPair(secretOf(1)).publicLine;
const SAM_KEY = inviteKeyPair(secretOf(2)).publicLine;
const INVITE_KEY = inviteKeyPair(secretOf(9)).publicLine;
const NEWCOMER_KEY = inviteKeyPair(secretOf(42)).publicLine;

let scratch = "";
const rigs: TestRig[] = [];
const children: ChildProcess[] = [];

before(async () => {
  scratch = await mkdtemp(join(realpathSync(tmpdir()), "orbita-s5-"));
  await writeFile(join(scratch, "pauser.py"), PAUSER, "utf8");
});

after(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const each of rigs) await each.cleanup();
  await rm(scratch, { recursive: true, force: true });
});

function parseReply(stdout: string): Reply {
  return JSON.parse(stdout.split("\n").filter((line) => line.trim() !== "").at(-1) ?? "") as Reply;
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

interface Computer {
  rig: TestRig;
  helper: string;
  run: (cmd: string, args: Record<string, unknown>) => Promise<Reply>;
}

async function computer(): Promise<Computer> {
  const rig = await makeTestRig();
  rigs.push(rig);
  await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(rig.home, ".ssh", "authorized_keys"), `${ALEX_KEY} alex\n${SAM_KEY} sam\n`, { mode: 0o600 });
  const helper = await ensureHelper(rig.exec, "local");
  const run = async (cmd: string, args: Record<string, unknown>): Promise<Reply> =>
    parseReply((await rig.exec({ target: "local", command: helperCommand(helper), stdin: helperStdin({ cmd, args }), timeoutMs: HELPER_WAIT_MS })).stdout);
  return { rig, helper: helper.replace("$HOME", rig.home), run };
}

async function teamWithInvite(at: Computer): Promise<{ record: Record<string, unknown>; inviteLine: string }> {
  ok(await at.run("name-set", { identityId: ALEX, name: "Alex", keys: [ALEX_KEY] }));
  ok(await at.run("name-set", { identityId: SAM, name: "Sam", keys: [SAM_KEY] }));
  const record = ok(await at.run("team-get", { identityId: ALEX, keys: [ALEX_KEY], seedName: "lab" }))["team"] as Record<string, unknown>;
  const invite = ok(await at.run("invite-create", { identityId: ALEX, key: INVITE_KEY }))["invite"] as { id: string };
  const inviteLine = (await authorized(at)).split("\n").find((line) => line.includes(`--enrol ${invite.id}"`));
  assert.ok(inviteLine !== undefined, "the invitation line is in authorized_keys");
  return { record, inviteLine };
}

const authorized = async (at: Computer): Promise<string> => readFile(join(at.rig.home, ".ssh", "authorized_keys"), "utf8");

async function inviteStates(at: Computer): Promise<string[]> {
  const file = JSON.parse(await readFile(join(at.rig.home, ".orbita-shared", "invites.json"), "utf8")) as { invites: { state: string }[] };
  return file.invites.map((entry) => entry.state);
}

/** sshd 的做法：取出 command="…" 交给 sh -c，stdin 是来登记的人自己的公钥 */
async function enrol(at: Computer, line: string, key: string): Promise<Reply> {
  const match = /^restrict,command="((?:[^"\\]|\\.)*)" /.exec(line);
  assert.ok(match !== null, `not a forced-command line: ${line}`);
  const command = (match[1] ?? "").replace(/\\(.)/g, "$1");
  const child = spawn("sh", ["-c", command], { env: { HOME: at.rig.home, PATH: "/usr/bin:/bin", SSH_ORIGINAL_COMMAND: "true" } });
  children.push(child);
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stdin.on("error", () => undefined);
  child.stdin.end(`${key}\n`);
  await once(child, "close");
  return parseReply(stdout);
}

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

async function files(at: Computer): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const name of ["people.json", "team.json", "invites.json", "removed.json"]) out[name] = await readFile(join(at.rig.home, ".orbita-shared", name), "utf8").catch(() => null);
  out["authorized_keys"] = await authorized(at);
  return out;
}

/** 一份「用过了」：先用的是另一把钥，Sam 后用、也加进了 authorized_keys：team-put 据此移走 Sam（改 people.json、删他的行） */
function usedBySomeoneElse(key: string): Record<string, unknown> {
  return { key, state: "used", expiresAt: Date.now() + 3_600_000, uses: [{ by: NEWCOMER_KEY, at: 1, added: true }, { by: SAM_KEY, at: 2, added: true }] };
}

/** team-put 经包装跑到换回那一步停住；返回放行与等它结束的两个把手 */
async function pausedTeamPut(at: Computer, args: Record<string, unknown>, pauseAt: "write-team" | "read-team", undoFails = ""): Promise<{ release: () => Promise<Reply> }> {
  const tag = String(children.length);
  const marker = join(scratch, `restore-${tag}.reached`);
  const go = join(scratch, `restore-${tag}.go`);
  const child = spawn("python3", [join(scratch, "pauser.py"), at.helper], {
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: at.rig.home, PAUSE_MARKER: marker, PAUSE_GO: go, PAUSE_AT: pauseAt, UNDO_FAILS: undoFails },
  });
  children.push(child);
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  const closed = once(child, "close");
  child.stdin.end(helperStdin({ cmd: "team-put", args }));
  await waitFor(async () => (await exists(marker)) || child.exitCode !== null, HELPER_WAIT_MS, `team-put reaches ${pauseAt}`);
  assert.ok(await exists(marker), `team-put reached ${pauseAt} (it ended instead: ${stdout})`);
  return {
    release: async () => {
      await writeFile(go, "");
      await closed;
      return parseReply(stdout);
    },
  };
}

async function enrolmentSurvives(at: Computer, inviteLine: string): Promise<void> {
  const keys = await authorized(at);
  assert.ok(keys.includes(NEWCOMER_KEY), "the newcomer's key, added by a legitimate enrolment, is still in authorized_keys");
  assert.ok(!keys.includes(inviteLine), "the invitation's temporary key line does not come back");
  assert.ok(!(await inviteStates(at)).includes("open"), `the used invitation is not reopened (${JSON.stringify(await inviteStates(at))})`);
}

describe("S5 · team-put 失败或拒绝时，窗口里另一进程完成的登记留着", { skip: POSIX_ONLY }, () => {
  test("S5 · 写 team.json 时盘满了 · 换回之前一次真的 --enrol 完成 · 登记留着、临时钥不回来", async () => {
    const at = await computer();
    const { record, inviteLine } = await teamWithInvite(at);
    const put = await pausedTeamPut(at, { identityId: ALEX, keys: [ALEX_KEY], team: record }, "write-team");
    assert.deepEqual(await enrol(at, inviteLine, NEWCOMER_KEY), { ok: true, data: { enrolled: true, added: true } }, "the enrolment completes inside the window");
    const reply = await put.release();
    assert.equal(reply.ok, false, `team-put failed (${JSON.stringify(reply)})`);
    await enrolmentSurvives(at, inviteLine);
  });

  test("S5 · 在改任何东西之前就拒了（other-team）· 换回之前一次真的 --enrol 完成 · 什么都不换回、登记留着", async () => {
    const at = await computer();
    const { record, inviteLine } = await teamWithInvite(at);
    const put = await pausedTeamPut(at, { identityId: ALEX, keys: [ALEX_KEY], team: { ...record, id: OTHER_TEAM } }, "read-team");
    assert.deepEqual(await enrol(at, inviteLine, NEWCOMER_KEY), { ok: true, data: { enrolled: true, added: true } }, "the enrolment completes inside the window");
    const afterEnrol = await files(at);
    const reply = await put.release();
    assert.equal(reply.error?.code, "other-team", JSON.stringify(reply));
    assert.deepEqual(await files(at), afterEnrol, "a refusal before any change puts nothing back: every file is as the enrolment left it");
    await enrolmentSurvives(at, inviteLine);
  });

  test("S5 · 写 team.json 失败、撤回时写 people.json 也失败 · 回执以 left half-changed 开头、点名 people.json，撤回了的不点名", async () => {
    const at = await computer();
    const { record } = await teamWithInvite(at);
    const put = await pausedTeamPut(at, { identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedBySomeoneElse(INVITE_KEY)] }, "write-team", "people.json");
    const reply = await put.release();
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.match(reply.error?.message ?? "", /^left half-changed: [^(]*people\.json/, `the reply names the file left half-changed (${JSON.stringify(reply)})`);
    assert.doesNotMatch(reply.error?.message ?? "", /^left half-changed: [^(]*authorized_keys/, "a file that was put back is not named");
    assert.ok((await authorized(at)).includes(SAM_KEY), "Sam's key line, removed by this command, is back");
  });
});

const NEWCOMER = "c".repeat(32);
const REJOINED = "d".repeat(32);
const OTHER_PC = "pc-0123456789ab";

/** 别的电脑那份团队记录里多了一个人（钥是 key）：team-put 把它带到这台，给他加一行 authorized_keys */
function withMemberFrom(record: Record<string, unknown>, id: string, name: string, key: string): Record<string, unknown> {
  const t = Date.now();
  const clock = { ...(record["clock"] as Record<string, number>) };
  const base = clock[OTHER_PC] ?? 0;
  clock[OTHER_PC] = base + 3;
  const stamp = (v: unknown, n: number): Record<string, unknown> => ({ v, c: OTHER_PC, n: base + n, t });
  const member = { id, createdAt: t, keys: [key], name: stamp(name, 1), role: stamp("member", 2), picture: stamp(null, 3) };
  return { ...record, members: [...(record["members"] as unknown[]), member], clock };
}

/** team-put 写 team.json 时盘满（不停：放行文件事先就在） */
async function failingTeamPut(at: Computer, args: Record<string, unknown>): Promise<Reply> {
  const tag = String(children.length);
  await writeFile(join(scratch, `restore-${tag}.go`), "");
  const put = await pausedTeamPut(at, args, "write-team");
  return put.release();
}

const sharedFile = (at: Computer, name: string): string => join(at.rig.home, ".orbita-shared", name);

/** 互联电脑上 invites.json 读不出来的两种样子；回修好的办法 */
async function spoilInvites(at: Computer, how: "bad-json" | "dangling"): Promise<() => Promise<void>> {
  const path = sharedFile(at, "invites.json");
  const good = await readFile(path, "utf8").catch(() => null);
  await rm(path, { force: true });
  if (how === "bad-json") await writeFile(path, '{"invites": [ 写坏');
  else await symlink(join(at.rig.home, "no-such-dir", "invites.json"), path);
  return async () => {
    await rm(path, { force: true });
    if (good !== null) await writeFile(path, good);
  };
}

interface Outcome {
  reply: Reply;
  halfNames: string;
  after: Record<string, string | null>;
}

/**
 * 要的终态：要么改任何东西之前就拒（每份文件一个字节不动），要么之后 authorized_keys 里没有这次加的那一行——除非回执说
 * left half-changed 并点名 authorized_keys；people.json / team.json 与回执一致（失败了：没有这个人）
 */
async function judged(at: Computer, before: Record<string, string | null>, reply: Reply, key: string, personId: string, call: string): Promise<Outcome> {
  const after = await files(at);
  assert.equal(reply.ok, false, `${call}: team-put does not succeed (${JSON.stringify(reply)})`);
  const message = reply.error?.message ?? "";
  const halfNames = /^left half-changed: ([^(]*)/.exec(message)?.[1] ?? "";
  const refusedUntouched = JSON.stringify(after) === JSON.stringify(before);
  if (!refusedUntouched) {
    if (!halfNames.includes("authorized_keys")) {
      assert.ok(!(after["authorized_keys"] ?? "").includes(key), `${call}: the login line this team-put added is gone, or the reply names authorized_keys (${JSON.stringify(reply)})`);
    }
    for (const name of ["people.json", "team.json"]) {
      if (!halfNames.includes(name)) assert.ok(!(after[name] ?? "").includes(personId), `${call}: ${name} does not carry the person of a failed team-put (${JSON.stringify(reply)})`);
    }
  }
  return { reply, halfNames, after };
}

describe("S5c · invites.json 读不出来时 team-put 写 team.json 失败", { skip: POSIX_ONLY }, () => {
  for (const how of ["bad-json", "dangling"] as const) {
    test(`S5c · invites.json ${how === "bad-json" ? "是坏 JSON" : "是悬空的软链"} · 别的电脑带来一个新人、写 team.json 失败 · 第一次、第二次同一个回答，这次加的登录行不留（或回执点名 authorized_keys）；修好之后普通一轮不留孤儿行`, async () => {
      const at = await computer();
      const { record } = await teamWithInvite(at);
      const incoming = withMemberFrom(record, NEWCOMER, "Neo", NEWCOMER_KEY);
      const repair = await spoilInvites(at, how);
      const before = await files(at);
      const args = { identityId: ALEX, keys: [ALEX_KEY], team: incoming };
      const first = await judged(at, before, await failingTeamPut(at, args), NEWCOMER_KEY, NEWCOMER, "call 1");
      const second = await judged(at, first.after, await failingTeamPut(at, args), NEWCOMER_KEY, NEWCOMER, "call 2");
      assert.equal(second.reply.error?.code, first.reply.error?.code, `call 2 answers as call 1 (${JSON.stringify([first.reply, second.reply])})`);
      assert.equal(second.halfNames, first.halfNames, "call 2 names the same files as call 1");
      await repair();
      ok(await at.run("team-get", { identityId: ALEX, keys: [ALEX_KEY] }));
      const people = await readFile(sharedFile(at, "people.json"), "utf8");
      const keys = await authorized(at);
      if (!people.includes(NEWCOMER) && !first.halfNames.includes("authorized_keys")) {
        assert.ok(!keys.includes(NEWCOMER_KEY), "repaired: an ordinary run leaves no login line for someone who is not in the team");
      }
      assert.ok(!(await lstat(sharedFile(at, "invites.json")).then((info) => info.isSymbolicLink(), () => false)), "the repaired invites.json is a plain file");
    });
  }

  test("S5c · 对照：invites.json 读得出来 · 同样带来一个新人、写 team.json 失败 · 这次加的登录行撤掉，名册里没有他，第二次同一个回答", async () => {
    const at = await computer();
    const { record } = await teamWithInvite(at);
    const before = await files(at);
    const args = { identityId: ALEX, keys: [ALEX_KEY], team: withMemberFrom(record, NEWCOMER, "Neo", NEWCOMER_KEY) };
    const first = await judged(at, before, await failingTeamPut(at, args), NEWCOMER_KEY, NEWCOMER, "call 1");
    assert.ok(!(first.after["authorized_keys"] ?? "").includes(NEWCOMER_KEY), "the line is gone");
    const second = await judged(at, first.after, await failingTeamPut(at, args), NEWCOMER_KEY, NEWCOMER, "call 2");
    assert.equal(second.reply.error?.code, first.reply.error?.code);
  });

  test("S5c · 5.6：移除的人换个身份、用同一把旧钥（它登记过邀请）再进来，写 team.json 失败 · 这次加回的那一行撤掉（或回执点名 authorized_keys）", async () => {
    const at = await computer();
    const { record, inviteLine } = await teamWithInvite(at);
    assert.deepEqual(await enrol(at, inviteLine, SAM_KEY), { ok: true, data: { enrolled: true, added: false } }, "Sam once used an invitation with his key");
    ok(await at.run("team-edit", { identityId: ALEX, keys: [ALEX_KEY], team: record, edit: { kind: "remove", personId: SAM } }));
    assert.ok(!(await authorized(at)).includes(SAM_KEY), "precondition: removing Sam took his line away");
    const current = ok(await at.run("team-get", { identityId: ALEX, keys: [ALEX_KEY] }))["team"] as Record<string, unknown>;
    const incoming = withMemberFrom(current, REJOINED, "Sam again", SAM_KEY);
    const before = await files(at);
    const args = { identityId: ALEX, keys: [ALEX_KEY], team: incoming };
    const first = await judged(at, before, await failingTeamPut(at, args), SAM_KEY, REJOINED, "call 1");
    const second = await judged(at, first.after, await failingTeamPut(at, args), SAM_KEY, REJOINED, "call 2");
    assert.equal(second.reply.error?.code, first.reply.error?.code, "call 2 answers as call 1");
  });
});
