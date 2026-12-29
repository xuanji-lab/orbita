/**
 * team-put 带来的 closedInvites：只在请求人与团队过了和别的团队命令同样的检查之后才动，只认这台发过的邀请，
 * 失败的一次什么都不改；团队的最后一位管理员不经这条路移走。对临时 HOME 调真的助手。
 */
import { realpathSync } from "node:fs";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, POSIX_ONLY, type TestRig } from "./test-rig.ts";

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const STRANGER = "e".repeat(32);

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
const FORGED_INVITE_KEY = ed25519(10);

const rigs: TestRig[] = [];
after(async () => {
  for (const each of rigs) await each.cleanup();
});

type Run = (cmd: string, args: Record<string, unknown>) => Promise<Reply>;

async function computer(): Promise<{ rig: TestRig; run: Run }> {
  const rig = await makeTestRig();
  rigs.push(rig);
  assert.ok(rig.home.startsWith(realpathSync(tmpdir())) && !rig.home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${rig.home}`);
  await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(rig.home, ".ssh", "authorized_keys"), `${ALEX_KEY} alex\n${SAM_KEY} sam\n`, { mode: 0o600 });
  const helper = await ensureHelper(rig.exec, "local");
  const run: Run = async (cmd, args) => {
    const result = await rig.exec({ target: "local", command: helperCommand(helper), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
    return JSON.parse(result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "") as Reply;
  };
  return { rig, run };
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

function failed(reply: Reply): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  return reply.error?.code ?? "";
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
const invites = async (rig: TestRig): Promise<string> => readFile(join(rig.home, ".orbita-shared", "invites.json"), "utf8");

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

describe("助手：closedInvites 先过检查、只认这台的邀请、失败不留半截", { skip: POSIX_ONLY }, () => {
  for (const [who, caller, callerKey, loserKey] of [
    ["Alex（唯一的管理员）", SAM, SAM_KEY, ALEX_KEY],
    ["Sam（成员）", ALEX, ALEX_KEY, SAM_KEY],
  ] as const) {
    test(`评审的复现：这台没有 invites.json，编一份事实说 ${who} 抢输了：谁都不移、角色不变、钥都在`, async () => {
      const at = await computer();
      const record = await team(at);
      const out = ok(await at.run("team-put", { identityId: caller, keys: [callerKey], team: record, closedInvites: [usedFact(FORGED_INVITE_KEY, loserKey)] }));
      assert.deepEqual(rolesOf(out["team"]), { [ALEX]: "manager", [SAM]: "member" });
      assert.ok((await authorized(at.rig)).includes(loserKey));
    });

    test(`这台发过邀请，但事实里的临时钥不是它的（说 ${who} 抢输了）：照样不拿它移人`, async () => {
      const at = await computer();
      const record = await team(at);
      await invite(at);
      const out = ok(await at.run("team-put", { identityId: caller, keys: [callerKey], team: record, closedInvites: [usedFact(FORGED_INVITE_KEY, loserKey)] }));
      assert.deepEqual(rolesOf(out["team"]), { [ALEX]: "manager", [SAM]: "member" });
      assert.ok((await authorized(at.rig)).includes(loserKey));
    });
  }

  test("评审的复现：对得上这台的邀请，但带来的是别的团队（other-team）：邀请还开着、那一行还在", async () => {
    const at = await computer();
    await team(at);
    await invite(at);
    const before = { invites: await invites(at.rig), authorized: await authorized(at.rig) };
    const other = await computer();
    const theirs = await team(other);
    assert.equal(failed(await at.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: theirs, closedInvites: [withdrawnFact(INVITE_KEY)] })), "other-team");
    assert.equal(await invites(at.rig), before.invites);
    assert.equal(await authorized(at.rig), before.authorized);
  });

  test("请求人不是成员（no-identity）：邀请的事实一样不动", async () => {
    const at = await computer();
    const record = await team(at);
    await invite(at);
    const before = { invites: await invites(at.rig), authorized: await authorized(at.rig) };
    assert.equal(failed(await at.run("team-put", { identityId: STRANGER, team: record, closedInvites: [withdrawnFact(INVITE_KEY)] })), "no-identity");
    assert.equal(await invites(at.rig), before.invites);
    assert.equal(await authorized(at.rig), before.authorized);
  });

  test("这台还没有团队（no-team）：邀请的事实一样不动", async () => {
    const at = await computer();
    ok(await at.run("name-set", { identityId: ALEX, name: "Alex", keys: [ALEX_KEY] }));
    await invite(at);
    await writeFile(join(at.rig.home, ".orbita-shared", "people.json"), JSON.stringify({ people: [] }));
    const before = { invites: await invites(at.rig), authorized: await authorized(at.rig) };
    const other = await computer();
    const theirs = await team(other);
    assert.equal(failed(await at.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: theirs, closedInvites: [withdrawnFact(INVITE_KEY)] })), "no-team");
    assert.equal(await invites(at.rig), before.invites);
    assert.equal(await authorized(at.rig), before.authorized);
  });

  test("检查都过了：对得上的撤回照样生效（记成 withdrawn、那一行删掉）", async () => {
    const at = await computer();
    const record = await team(at);
    await invite(at);
    const out = ok(await at.run("team-put", { identityId: SAM, keys: [SAM_KEY], team: record, closedInvites: [withdrawnFact(INVITE_KEY)] }));
    assert.match(await invites(at.rig), /"state": "withdrawn"/);
    assert.ok(!(await authorized(at.rig)).includes(INVITE_KEY));
    assert.ok(Array.isArray(out["closedInvites"]) && (out["closedInvites"] as { state: string }[]).some((fact) => fact.state === "withdrawn"));
  });

  test("对得上这台的邀请、Alex 真的抢输了，可他是唯一的管理员：不经这条路移走，团队不会没有管理员", async () => {
    const at = await computer();
    const record = await team(at);
    await invite(at);
    const out = ok(await at.run("team-put", { identityId: SAM, keys: [SAM_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, ALEX_KEY)] }));
    assert.equal(rolesOf(out["team"])[ALEX], "manager");
    assert.ok((await authorized(at.rig)).includes(ALEX_KEY));
  });

  test("对照：对得上这台的邀请、抢输的是普通成员 Sam：照旧移走、钥删掉", async () => {
    const at = await computer();
    const record = await team(at);
    await invite(at);
    const out = ok(await at.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record, closedInvites: [usedFact(INVITE_KEY, SAM_KEY)] }));
    assert.deepEqual(rolesOf(out["team"]), { [ALEX]: "manager" });
    assert.ok(!(await authorized(at.rig)).includes(SAM_KEY));
  });
});
