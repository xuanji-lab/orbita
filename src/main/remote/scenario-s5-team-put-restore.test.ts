/**
 * 验收矩阵 S5：team-put 写不进去、或在改任何东西之前就拒了，换回之前另一个进程用真的 --enrol 完成了一次登记。
 * 那次登记留着：新钥在 authorized_keys 里，邀请仍是用过的，临时钥那一行不回来。
 * 先后由一层包装定：换回那一步先落一个标记文件、等测试放行才往下走；登记在这中间跑完。
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { inviteKeyPair } from "./invite-keys.ts";
import { POSIX_ONLY, makeTestRig, waitFor, type TestRig } from "./test-rig.ts";

const PAUSER = String.raw`import errno, os, sys, time
helper = sys.argv[1]
marker = os.environ["PAUSE_MARKER"]
go = os.environ["PAUSE_GO"]
target = os.environ.get("FAIL_REPLACE", "")
ns = {"__name__": "orbita_helper", "__file__": helper}
with open(helper, "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), helper, "exec"), ns)
real_restore = ns["team_files_restore"]
def restore(home, before):
    open(marker, "w").close()
    deadline = time.time() + 60
    while not os.path.exists(go) and time.time() < deadline:
        time.sleep(0.02)
    return real_restore(home, before)
ns["team_files_restore"] = restore
real_replace = os.replace
fired = []
def replace(src, dst, *args, **kwargs):
    if target and not fired and str(dst).endswith(os.sep + target):
        fired.append(dst)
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
    parseReply((await rig.exec({ target: "local", command: helperCommand(helper), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 })).stdout);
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

/** team-put 经包装跑到换回那一步停住；返回放行与等它结束的两个把手 */
async function pausedTeamPut(at: Computer, args: Record<string, unknown>, failReplace: string): Promise<{ release: () => Promise<Reply> }> {
  const tag = String(children.length);
  const marker = join(scratch, `restore-${tag}.reached`);
  const go = join(scratch, `restore-${tag}.go`);
  const child = spawn("python3", [join(scratch, "pauser.py"), at.helper], {
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: at.rig.home, PAUSE_MARKER: marker, PAUSE_GO: go, FAIL_REPLACE: failReplace },
  });
  children.push(child);
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  const closed = once(child, "close");
  child.stdin.end(helperStdin({ cmd: "team-put", args }));
  await waitFor(async () => (await exists(marker)) || child.exitCode !== null, 20_000, "team-put reaches its restore");
  assert.ok(await exists(marker), `team-put reached the restore step (it ended instead: ${stdout})`);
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
    const put = await pausedTeamPut(at, { identityId: ALEX, keys: [ALEX_KEY], team: record }, "team.json");
    assert.deepEqual(await enrol(at, inviteLine, NEWCOMER_KEY), { ok: true, data: { enrolled: true, added: true } }, "the enrolment completes inside the window");
    const reply = await put.release();
    assert.equal(reply.ok, false, `team-put failed (${JSON.stringify(reply)})`);
    await enrolmentSurvives(at, inviteLine);
  });

  test("S5 · 在改任何东西之前就拒了（other-team）· 换回之前一次真的 --enrol 完成 · 什么都不换回、登记留着", async () => {
    const at = await computer();
    const { record, inviteLine } = await teamWithInvite(at);
    const put = await pausedTeamPut(at, { identityId: ALEX, keys: [ALEX_KEY], team: { ...record, id: OTHER_TEAM } }, "");
    assert.deepEqual(await enrol(at, inviteLine, NEWCOMER_KEY), { ok: true, data: { enrolled: true, added: true } }, "the enrolment completes inside the window");
    const reply = await put.release();
    assert.equal(reply.error?.code, "other-team", JSON.stringify(reply));
    await enrolmentSurvives(at, inviteLine);
  });
});
