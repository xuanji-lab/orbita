/**
 * 团队里移除一个人：这台上一把对方的钥匙都不在（名册里没记、或记着的不在 authorized_keys 里）也不再有可做的，
 * pending 照样去掉这台，但记进 unkeyed，客户端据此照实说。钥匙在、因为留下的人也在用而留着的不算 unkeyed。
 * 改不了 authorized_keys 的留在 pending 里。
 * 对临时 HOME 调真的助手。
 */
import { realpathSync } from "node:fs";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, POSIX_ONLY, type TestRig } from "./test-rig.ts";

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

interface Removal {
  id: string;
  pending: string[];
  unkeyed?: string[];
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

const rigs: TestRig[] = [];
after(async () => {
  for (const each of rigs) await each.cleanup();
});

async function box(): Promise<{ rig: TestRig; run: (cmd: string, args: Record<string, unknown>) => Promise<Reply> }> {
  const rig = await makeTestRig();
  rigs.push(rig);
  assert.ok(rig.home.startsWith(realpathSync(tmpdir())) && !rig.home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${rig.home}`);
  const helper = await ensureHelper(rig.exec, "local");
  const run = async (cmd: string, args: Record<string, unknown>): Promise<Reply> => {
    const result = await rig.exec({ target: "local", command: helperCommand(helper), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
    return JSON.parse(result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "") as Reply;
  };
  return { rig, run };
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

const akPath = (rig: TestRig): string => join(rig.home, ".ssh", "authorized_keys");

/** Alex（管理员，钥匙记在名下）与 Sam；samKey = Sam 起名时报来的钥匙（那时 authorized_keys 里得有它才记得下） */
async function team(rig: TestRig, run: (cmd: string, args: Record<string, unknown>) => Promise<Reply>, samKey: boolean | "shared"): Promise<string> {
  await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(akPath(rig), `${ALEX_KEY} alex\n${SAM_KEY} sam\n`, { mode: 0o600 });
  ok(await run("name-set", { identityId: ALEX, name: "Alex", keys: [ALEX_KEY] }));
  const samKeys = samKey === "shared" ? [ALEX_KEY] : samKey ? [SAM_KEY] : null;
  ok(await run("name-set", { identityId: SAM, name: "Sam", ...(samKeys === null ? {} : { keys: samKeys }) }));
  return String(ok(await run("team-get", { identityId: ALEX, keys: [ALEX_KEY], seedName: "lab" }))["self"]);
}

async function removeSam(run: (cmd: string, args: Record<string, unknown>) => Promise<Reply>): Promise<{ removal: Removal; team: Record<string, unknown> }> {
  const data = ok(await run("team-edit", { identityId: ALEX, keys: [ALEX_KEY], edit: { kind: "remove", personId: SAM } }));
  const record = data["team"] as { removed: Removal[] };
  const removal = record.removed.find((item) => item.id === SAM);
  assert.ok(removal !== undefined);
  return { removal, team: data["team"] as Record<string, unknown> };
}

describe("助手：团队移除一个人，这台上一把对方的钥匙都不在", { skip: POSIX_ONLY }, () => {
  test("名册里没记他的钥匙：pending 去掉这台，unkeyed 记下这台；authorized_keys 不动", async () => {
    const { rig, run } = await box();
    const self = await team(rig, run, false);
    const before = await readFile(akPath(rig), "utf8");
    const { removal } = await removeSam(run);
    assert.deepEqual(removal.pending, []);
    assert.deepEqual(removal.unkeyed, [self]);
    assert.equal(await readFile(akPath(rig), "utf8"), before);
  });

  test("记着他的钥匙、但 authorized_keys 里已经没有：同样记 unkeyed", async () => {
    const { rig, run } = await box();
    const self = await team(rig, run, true);
    await writeFile(akPath(rig), `${ALEX_KEY} alex\n`, { mode: 0o600 });
    const { removal } = await removeSam(run);
    assert.deepEqual(removal.pending, []);
    assert.deepEqual(removal.unkeyed, [self]);
  });

  test("删到了他的钥匙：pending 去掉这台，不记 unkeyed", async () => {
    const { rig, run } = await box();
    await team(rig, run, true);
    const { removal } = await removeSam(run);
    assert.deepEqual(removal.pending, []);
    assert.equal(removal.unkeyed, undefined);
    assert.ok(!(await readFile(akPath(rig), "utf8")).includes(SAM_KEY));
  });

  test("对方的钥匙在、可留下的 Alex 也用这把：钥匙留着，pending 去掉这台，不记 unkeyed", async () => {
    const { rig, run } = await box();
    await team(rig, run, "shared");
    const { removal } = await removeSam(run);
    assert.deepEqual(removal.pending, []);
    assert.equal(removal.unkeyed, undefined);
    assert.ok((await readFile(akPath(rig), "utf8")).includes(ALEX_KEY));
  });

  test("改不了 authorized_keys：这台留在 pending 里，不记 unkeyed", async () => {
    const { rig, run } = await box();
    const self = await team(rig, run, true);
    await rm(akPath(rig));
    await mkdir(akPath(rig));
    const { removal } = await removeSam(run);
    assert.deepEqual(removal.pending, [self]);
    assert.equal(removal.unkeyed, undefined);
  });

  test("合并：带来的记录里没有 unkeyed（老助手收过的那份）也不丢这台记下的；两边的并起来", async () => {
    const { rig, run } = await box();
    const self = await team(rig, run, false);
    const { team: record } = await removeSam(run);
    const other = "pc-0123456789ab";
    const stripped = { ...record, removed: (record["removed"] as Removal[]).map(({ unkeyed: _unkeyed, ...rest }) => rest) };
    const merged = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: stripped }))["team"] as { removed: Removal[] };
    assert.deepEqual(merged.removed.find((item) => item.id === SAM)?.unkeyed, [self]);
    const withOther = { ...record, removed: (record["removed"] as Removal[]).map((item) => ({ ...item, unkeyed: [other] })) };
    const both = ok(await run("team-put", { identityId: ALEX, keys: [ALEX_KEY], team: withOther }))["team"] as { removed: Removal[] };
    assert.deepEqual(both.removed.find((item) => item.id === SAM)?.unkeyed, [other, self].sort());
  });
});
