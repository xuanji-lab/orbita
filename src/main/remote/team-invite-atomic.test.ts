/**
 * team-put 的邀请交换要么全做完、要么一样不动：invites.json、authorized_keys 改过之后，people.json 或 team.json 写不进去，
 * 这几个文件都回到动手之前的样子。对临时 HOME 调真的助手，写文件那一步由一层包装按名字弄坏一次。
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, POSIX_ONLY, type TestRig } from "./test-rig.ts";

const BREAKER = String.raw`import errno, os, sys
helper = sys.argv[1]
target = os.environ.get("FAIL_REPLACE", "")
real_replace = os.replace
fired = []
def replace(src, dst, *args, **kwargs):
    if target and not fired and str(dst).endswith(os.sep + target):
        fired.append(dst)
        raise OSError(errno.ENOSPC, "No space left on device", str(dst))
    return real_replace(src, dst, *args, **kwargs)
os.replace = replace
sys.argv = [helper, "--stdin"]
with open(helper, "r", encoding="utf-8") as handle:
    source = handle.read()
exec(compile(source, helper, "exec"), {"__name__": "__main__", "__file__": helper})
`;

let scratch = "";
let breakerPath = "";
before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "orbita-team-atomic-test-"));
  breakerPath = join(scratch, "breaker.py");
  await writeFile(breakerPath, BREAKER, "utf8");
});
const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

interface Team {
  members: { id: string; role: { v: string } }[];
}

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
const INVITE_KEY = ed25519(9);

const rigs: TestRig[] = [];
after(async () => {
  for (const each of rigs) await each.cleanup();
  await rm(scratch, { recursive: true, force: true });
});

type Run = (cmd: string, args: Record<string, unknown>, failAt?: string) => Promise<Reply>;

/** 同一个助手文件，经包装跑：写到名字是 failAt 的文件那一步失败一次 */
async function broken(home: string, helper: string, failAt: string, stdin: string): Promise<string> {
  const child = spawn("python3", [breakerPath, helper], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, FAIL_REPLACE: failAt } });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stdin.end(stdin);
  await once(child, "close");
  return stdout;
}

async function computer(): Promise<{ rig: TestRig; run: Run }> {
  const rig = await makeTestRig();
  rigs.push(rig);
  assert.ok(rig.home.startsWith(realpathSync(tmpdir())) && !rig.home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${rig.home}`);
  await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(rig.home, ".ssh", "authorized_keys"), `${ALEX_KEY} alex\n${SAM_KEY} sam\n`, { mode: 0o600 });
  const helper = await ensureHelper(rig.exec, "local");
  const run: Run = async (cmd, args, failAt) => {
    const stdin = helperStdin({ cmd, args });
    const stdout =
      failAt === undefined
        ? (await rig.exec({ target: "local", command: helperCommand(helper), stdin, timeoutMs: 30_000 })).stdout
        : await broken(rig.home, helper.replace("$HOME", rig.home), failAt, stdin);
    return JSON.parse(stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "") as Reply;
  };
  return { rig, run };
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

/** Alex（唯一的管理员）与 Sam（成员），钥都记在名下；回团队记录 */
async function team(at: { run: Run }): Promise<Record<string, unknown>> {
  ok(await at.run("name-set", { identityId: ALEX, name: "Alex", keys: [ALEX_KEY] }));
  ok(await at.run("name-set", { identityId: SAM, name: "Sam", keys: [SAM_KEY] }));
  return ok(await at.run("team-get", { identityId: ALEX, keys: [ALEX_KEY], seedName: "lab" }))["team"] as Record<string, unknown>;
}

/** 这台发一份邀请（临时钥 INVITE_KEY） */
async function invite(at: { run: Run }): Promise<void> {
  ok(await at.run("invite-create", { identityId: ALEX, key: INVITE_KEY }));
}

const authorized = async (rig: TestRig): Promise<string> => readFile(join(rig.home, ".ssh", "authorized_keys"), "utf8");

/** 一份「用过了」：先用的是 WINNER_KEY，后用、也加进了 authorized_keys 的是 loser */
function usedFact(key: string, loser: string): Record<string, unknown> {
  return { key, state: "used", expiresAt: Date.now() + 3_600_000, uses: [{ by: WINNER_KEY, at: 1, added: true }, { by: loser, at: 2, added: true }] };
}

function withdrawnFact(key: string): Record<string, unknown> {
  return { key, state: "withdrawn", expiresAt: Date.now() + 3_600_000, uses: [] };
}

function rolesOf(record: unknown): Record<string, string> {
  return Object.fromEntries((record as Team).members.map((item) => [item.id, item.role.v]));
}


async function files(rig: TestRig): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const [name, path] of [
    ["authorized_keys", join(rig.home, ".ssh", "authorized_keys")],
    ["invites.json", join(rig.home, ".orbita-shared", "invites.json")],
    ["people.json", join(rig.home, ".orbita-shared", "people.json")],
    ["team.json", join(rig.home, ".orbita-shared", "team.json")],
  ] as const) {
    out[name] = await readFile(path, "utf8").catch(() => null);
  }
  return out;
}

describe("助手：team-put 的邀请交换中途写不进去，几个文件都回到动手之前", { skip: POSIX_ONLY }, () => {
  for (const failAt of ["team.json", "people.json"]) {
    test(`抢输的 Sam 要移走、钥要删，写 ${failAt} 时盘满了：失败，authorized_keys、invites.json、people.json、team.json 一字不差`, async () => {
      const at = await computer();
      const record = await team(at);
      await invite(at);
      const before = await files(at.rig);
      assert.notEqual(before["team.json"], null);
      const reply = await at.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] }, failAt);
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.deepEqual(await files(at.rig), before);
      assert.ok((await authorized(at.rig)).includes(SAM_KEY));
    });
  }

  test("撤回一份邀请，写 team.json 时盘满了：邀请还开着、临时钥那一行还在", async () => {
    const at = await computer();
    const record = await team(at);
    await invite(at);
    const before = await files(at.rig);
    const reply = await at.run("team-put", { identityId: SAM, keys: [SAM_KEY], team: record, closedInvites: [withdrawnFact(INVITE_KEY)] }, "team.json");
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.deepEqual(await files(at.rig), before);
    assert.ok((await authorized(at.rig)).includes(INVITE_KEY));
  });

  test("对照：同一层包装、什么都不弄坏：照旧移走 Sam、删掉他的钥", async () => {
    const at = await computer();
    const record = await team(at);
    await invite(at);
    const out = ok(await at.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] }, ""));
    assert.deepEqual(rolesOf(out["team"]), { [ALEX]: "manager" });
    assert.ok(!(await authorized(at.rig)).includes(SAM_KEY));
  });
});
