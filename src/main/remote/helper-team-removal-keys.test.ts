/**
 * 移除一个人的记录从别的电脑带过来：这台名册里记着他的哪几把钥，就从 authorized_keys 删哪几把，不管带来的记录里列了什么；
 * 只有这台名册里一把他的钥都没有（或 authorized_keys 里已经没有）才记 unkeyed。
 * 两个临时家目录扮演团队的两台电脑：gpubox（A）建团队、labbox（B）加入；Sam 的钥只在 labbox 上登记过，
 * gpubox 移除他时记录里的 keys 是空的。对临时 HOME 调真的助手。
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
const JOIN_AS = "pc-0000000000bb";
let LABBOX = "";

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

interface Removal {
  id: string;
  keys: string[];
  pending: string[];
  unkeyed?: string[];
}

interface Team {
  members: { id: string; keys: string[] }[];
  removed: Removal[];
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
const SAM_KEY_2 = ed25519(3);

const rigs: TestRig[] = [];
after(async () => {
  for (const each of rigs) await each.cleanup();
});

type Run = (cmd: string, args: Record<string, unknown>) => Promise<Reply>;

async function computer(keys: string[]): Promise<{ rig: TestRig; run: Run }> {
  const rig = await makeTestRig();
  rigs.push(rig);
  assert.ok(rig.home.startsWith(realpathSync(tmpdir())) && !rig.home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${rig.home}`);
  await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(rig.home, ".ssh", "authorized_keys"), keys.map((key) => `${key}\n`).join(""), { mode: 0o600 });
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

const authorized = async (rig: TestRig): Promise<string> => readFile(join(rig.home, ".ssh", "authorized_keys"), "utf8");

/**
 * gpubox 上 Alex（管理员）与 Sam（名下没有钥）；labbox 加入。samOnLabbox = labbox 上 Sam 名下记的钥（那里的 authorized_keys 里也有）。
 * known = false：labbox 加入时 Sam 还不在团队里（之后才在 gpubox 起名），labbox 从没见过他
 */
async function teamOfTwo(samOnLabbox: string[], known = true): Promise<{ a: Awaited<ReturnType<typeof computer>>; b: Awaited<ReturnType<typeof computer>> }> {
  const a = await computer([ALEX_KEY]);
  const b = await computer([ALEX_KEY, ...samOnLabbox]);
  ok(await a.run("name-set", { identityId: ALEX, name: "Alex", keys: [ALEX_KEY] }));
  if (known) ok(await a.run("name-set", { identityId: SAM, name: "Sam" }));
  const created = ok(await a.run("team-get", { identityId: ALEX, keys: [ALEX_KEY], seedName: "lab" }));
  ok(await b.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: created["team"], join: { computerId: JOIN_AS, name: "labbox" } }));
  LABBOX = String(ok(await b.run("team-get", { identityId: ALEX, keys: [ALEX_KEY] }))["self"]);
  assert.match(LABBOX, /^pc-[0-9a-f]{12}$/);
  const joined = ok(await b.run("team-get", { identityId: ALEX, keys: [ALEX_KEY] }))["team"];
  ok(await a.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: joined }));
  if (known && samOnLabbox.length > 0) {
    const onB = ok(await b.run("team-get", { identityId: SAM, keys: samOnLabbox }))["team"] as Team;
    assert.deepEqual(onB.members.find((item) => item.id === SAM)?.keys, [...samOnLabbox].sort(), "labbox's roster holds Sam's keys");
  }
  if (!known) ok(await a.run("name-set", { identityId: SAM, name: "Sam" }));
  return { a, b };
}

/** gpubox 上 Alex 移除 Sam，回那份记录（带到 labbox 用） */
async function removeOnA(a: { run: Run }, keys?: string[]): Promise<Record<string, unknown>> {
  const record = ok(await a.run("team-edit", { identityId: ALEX, keys: [ALEX_KEY], edit: { kind: "remove", personId: SAM } }))["team"] as Record<string, unknown> & Team;
  if (keys === undefined) return record;
  return { ...record, removed: record.removed.map((item) => (item.id === SAM ? { ...item, keys } : item)) };
}

async function deliverToB(b: { run: Run }, record: Record<string, unknown>): Promise<Removal> {
  const team = ok(await b.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: record }))["team"] as Team;
  const removal = team.removed.find((item) => item.id === SAM);
  assert.ok(removal !== undefined);
  assert.equal(team.members.some((item) => item.id === SAM), false);
  return removal;
}

describe("助手：移除的记录从别的电脑带来，这台名册里他的钥照样删", { skip: POSIX_ONLY }, () => {
  test("记录里带着 K：labbox 删 K，不记 unkeyed", async () => {
    const { a, b } = await teamOfTwo([SAM_KEY]);
    const removal = await deliverToB(b, await removeOnA(a, [SAM_KEY]));
    assert.ok(!(await authorized(b.rig)).includes(SAM_KEY));
    assert.deepEqual(removal.pending.includes(LABBOX), false);
    assert.equal(removal.unkeyed?.includes(LABBOX) ?? false, false);
  });

  test("评审的复现：gpubox 的记录里 keys 为空，labbox 的名册与 authorized_keys 里有 K：K 删掉，labbox 不记 unkeyed，记录里补上 K", async () => {
    const { a, b } = await teamOfTwo([SAM_KEY]);
    const record = await removeOnA(a);
    assert.deepEqual((record as unknown as Team).removed.find((item) => item.id === SAM)?.keys, [], "gpubox never held Sam's key");
    const removal = await deliverToB(b, record);
    assert.ok(!(await authorized(b.rig)).includes(SAM_KEY), "Sam's key must leave labbox's authorized_keys");
    assert.ok((await authorized(b.rig)).includes(ALEX_KEY));
    assert.equal(removal.unkeyed?.includes(LABBOX) ?? false, false, "labbox did hold a key for Sam");
    assert.deepEqual(removal.pending.includes(LABBOX), false);
    assert.ok(removal.keys.includes(SAM_KEY), "the removal now carries the key, so every computer drops it");
  });

  test("记录里 keys 为空、labbox 名册里也没有他的钥：authorized_keys 不动，记 unkeyed", async () => {
    const { a, b } = await teamOfTwo([]);
    const before = await authorized(b.rig);
    const removal = await deliverToB(b, await removeOnA(a, []));
    assert.equal(await authorized(b.rig), before);
    assert.ok(removal.unkeyed?.includes(LABBOX), JSON.stringify(removal));
    assert.equal(removal.pending.includes(LABBOX), false);
  });

  test("labbox 上他名下两把钥、记录只列一把：两把都删", async () => {
    const { a, b } = await teamOfTwo([SAM_KEY, SAM_KEY_2]);
    const removal = await deliverToB(b, await removeOnA(a, [SAM_KEY]));
    const left = await authorized(b.rig);
    assert.ok(!left.includes(SAM_KEY) && !left.includes(SAM_KEY_2), left);
    assert.equal(removal.unkeyed?.includes(LABBOX) ?? false, false);
  });

  test("同一份移除带来两次：第二次什么都不变，钥不回来，也不补记 unkeyed", async () => {
    const { a, b } = await teamOfTwo([SAM_KEY]);
    const record = await removeOnA(a, []);
    await deliverToB(b, record);
    const after = await authorized(b.rig);
    const again = await deliverToB(b, record);
    assert.equal(await authorized(b.rig), after);
    assert.ok(!after.includes(SAM_KEY));
    assert.equal(again.unkeyed?.includes(LABBOX) ?? false, false);
    assert.ok(again.keys.includes(SAM_KEY));
  });

  test("移除先于这个人到 labbox（labbox 从没见过他）：authorized_keys 不动（不认得的钥不删），记 unkeyed；之后带来的旧记录也不把他加回来", async () => {
    const { a, b } = await teamOfTwo([], false);
    await writeFile(join(b.rig.home, ".ssh", "authorized_keys"), `${ALEX_KEY}\n${SAM_KEY} by-hand\n`, { mode: 0o600 });
    const stale = ok(await a.run("team-get", { identityId: ALEX, keys: [ALEX_KEY] }))["team"] as Record<string, unknown>;
    const removal = await deliverToB(b, await removeOnA(a, []));
    assert.ok(removal.unkeyed?.includes(LABBOX), JSON.stringify(removal));
    assert.ok((await authorized(b.rig)).includes(SAM_KEY), "a key labbox's roster never held for Sam is not touched");
    const team = ok(await b.run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: stale }))["team"] as Team;
    assert.equal(team.members.some((item) => item.id === SAM), false);
  });
});
