/**
 * 团队记录：两个临时家目录扮演一个团队的两台电脑（各自的 authorized_keys、people.json），第三个扮演另一个团队的账号。
 * HOME 恒在 TMPDIR 下（test-rig 的 mkdtemp），这台机器真正的 ~/.ssh 与 ~/.orbita-shared 碰不到。
 */
import { realpathSync } from "node:fs";
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { POSIX_ONLY, makeTestRig, type TestRig } from "./test-rig.ts";

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const ZHOU = "c".repeat(32);
const JO = "d".repeat(32);

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

interface Box {
  rig: TestRig;
  helper: string;
}

const rigs: TestRig[] = [];

after(async () => {
  for (const each of rigs) await each.cleanup();
});

async function box(): Promise<Box> {
  const rig = await makeTestRig();
  rigs.push(rig);
  assert.ok(rig.home.startsWith(realpathSync(tmpdir())) && !rig.home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${rig.home}`);
  return { rig, helper: await ensureHelper(rig.exec, "local") };
}

async function run(at: Box, cmd: string, args: Record<string, unknown>): Promise<Reply> {
  const result = await at.rig.exec({ target: "local", command: helperCommand(at.helper), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
  const line = result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
  try {
    return JSON.parse(line) as Reply;
  } catch {
    throw new Error(`helper printed no JSON: ${result.stdout}\n${result.stderr}`);
  }
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

function failure(reply: Reply): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  return reply.error?.code ?? "";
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
const ZHOU_KEY = ed25519(3);
const STRANGER_KEY = ed25519(9);

async function writeAuthorized(at: Box, content: string): Promise<void> {
  await mkdir(join(at.rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(at.rig.home, ".ssh", "authorized_keys"), content, { mode: 0o600 });
}

async function authorized(at: Box): Promise<string> {
  try {
    return await readFile(join(at.rig.home, ".ssh", "authorized_keys"), "utf8");
  } catch {
    return "";
  }
}

async function writeRoster(at: Box, entries: unknown[]): Promise<void> {
  await mkdir(join(at.rig.home, ".orbita-shared"), { recursive: true });
  await writeFile(join(at.rig.home, ".orbita-shared", "people.json"), JSON.stringify({ people: entries }), "utf8");
}

async function roster(at: Box): Promise<Record<string, unknown>[]> {
  return (JSON.parse(await readFile(join(at.rig.home, ".orbita-shared", "people.json"), "utf8")) as { people: Record<string, unknown>[] }).people;
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

type Stamp = { v: unknown; c: string; n: number; t: number };
interface Record_ {
  id: string;
  self: string;
  name: Stamp;
  members: { id: string; keys: string[]; name: Stamp; role: Stamp }[];
  removed: { id: string; pending: string[]; keys: string[] }[];
  computers: { id: string; name: Stamp }[];
  conflicts: { person: string | null; field: string; kept: string; lost: string }[];
}

function team(reply: Reply): Record_ {
  return ok(reply)["team"] as Record_;
}

function roleOf(record: Record_, id: string): unknown {
  return record.members.find((m) => m.id === id)?.role.v;
}

/** 一台有旧名册（升级前）的电脑：Alex 管理员、Sam、Zhou 可以邀请，三人的钥匙都在 authorized_keys 里 */
async function legacyBox(): Promise<Box> {
  const at = await box();
  await writeAuthorized(at, `${ALEX_KEY} alex\n${SAM_KEY} sam\n${ZHOU_KEY} zhou\n${STRANGER_KEY} not-orbita\n`);
  await writeRoster(at, [
    { id: ALEX, name: "Alex", createdAt: 1, manager: true, keys: [ALEX_KEY] },
    { id: SAM, name: "Sam", createdAt: 2, keys: [SAM_KEY], line: { kind: "direct", medianMs: 5, lost: 0, at: 3 } },
    { id: ZHOU, name: "Zhou", createdAt: 3, invite: true, keys: [ZHOU_KEY] },
  ]);
  return at;
}

/** A 是迁移来的团队，B 是新建的空账号、由 Alex 加进来 */
async function twoComputers(): Promise<{ a: Box; b: Box; record: Record_ }> {
  const a = await legacyBox();
  const b = await box();
  await writeAuthorized(b, `${ALEX_KEY} alex\n`);
  const first = team(await run(a, "team-get", { identityId: ALEX, seedName: "gpubox" }));
  const joined = team(await run(b, "team-put", { identityId: ALEX, team: first, join: { computerId: "pc-00000000000b", name: "labbox" } }));
  const back = team(await run(a, "team-put", { identityId: ALEX, team: joined }));
  return { a, b, record: back };
}

describe("助手：迁移（升级前的名册成了只有这一台的团队）", { skip: POSIX_ONLY }, () => {
  test("成员、角色、钥匙都在，团队名取这台的名字；谁也不用重新加入", async () => {
    const a = await legacyBox();
    const got = ok(await run(a, "team-get", { identityId: SAM, seedName: "gpubox" }));
    const record = got["team"] as Record_;
    assert.match(record.id, /^tm-[0-9a-f]{16}$/);
    assert.equal(record.name.v, "gpubox");
    assert.deepEqual(record.computers.map((c) => c.name.v), ["gpubox"]);
    assert.deepEqual([roleOf(record, ALEX), roleOf(record, SAM), roleOf(record, ZHOU)], ["manager", "member", "inviter"]);
    assert.deepEqual(got["me"], { id: SAM, name: "Sam" });
    assert.deepEqual(got["holding"], { kind: "team", teamId: record.id, name: "gpubox", members: 3 });
    const people = await roster(a);
    assert.deepEqual(people.find((p) => p["id"] === SAM)?.["line"], { kind: "direct", medianMs: 5, lost: 0, at: 3 }, "per-computer line reports stay");
    assert.equal((await authorized(a)).includes(`${STRANGER_KEY} not-orbita`), true);
  });

  test("两个人先后升级（任意顺序）得到同一个团队 id：第一个写下的定，后来的读它", async () => {
    const a = await legacyBox();
    const [x, y] = await Promise.all([run(a, "team-get", { identityId: ALEX, seedName: "gpubox" }), run(a, "team-get", { identityId: SAM, seedName: "my-name-for-it" })]);
    assert.equal(team(x).id, team(y).id);
    assert.equal(team(await run(a, "team-get", {})).id, team(x).id);
  });

  test("老客户端照旧：升级后的电脑上老命令（name-set、mark-set）照常，改动下一次读团队时记进团队", async () => {
    const a = await legacyBox();
    ok(await run(a, "team-get", { identityId: ALEX, seedName: "gpubox" }));
    ok(await run(a, "mark-set", { identityId: ALEX, personId: SAM, mark: "invite", value: true }));
    ok(await run(a, "name-set", { identityId: JO, name: "Jo" }));
    const record = team(await run(a, "team-get", { identityId: ALEX }));
    assert.equal(roleOf(record, SAM), "inviter");
    assert.equal(roleOf(record, JO), "member");
  });

  test("新建的空账号：什么都不写，holding = empty", async () => {
    const b = await box();
    const got = ok(await run(b, "team-get", {}));
    assert.deepEqual(got["holding"], { kind: "empty" });
    assert.equal(got["team"], null);
    assert.equal(await exists(join(b.rig.home, ".orbita-shared", "team.json")), false);
  });
});

describe("助手：一个团队两台电脑，名册每台一样", { skip: POSIX_ONLY }, () => {
  test("把空账号加进团队：名册与成员的钥匙都写过去，别的行不碰", async () => {
    const { b, record } = await twoComputers();
    assert.deepEqual(record.computers.map((c) => c.name.v), ["gpubox", "labbox"]);
    assert.deepEqual((await roster(b)).map((p) => [p["id"], p["manager"] === true, p["invite"] === true]), [
      [ALEX, true, false],
      [SAM, false, false],
      [ZHOU, false, true],
    ]);
    const keys = await authorized(b);
    for (const key of [ALEX_KEY, SAM_KEY, ZHOU_KEY]) assert.equal(keys.includes(key), true);
    assert.equal(keys.startsWith(`${ALEX_KEY} alex\n`), true, "existing lines stay byte for byte");
  });

  test("在 A 上改的角色带到 B：B 的 people.json 跟着变，B 上的老检查（管理员才能改线路等）认它", async () => {
    const { a, b } = await twoComputers();
    const edited = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "manager" } }));
    ok(await run(b, "team-put", { identityId: ALEX, team: edited }));
    assert.equal((await roster(b)).find((p) => p["id"] === SAM)?.["manager"], true);
    ok(await run(b, "mark-set", { identityId: SAM, personId: ZHOU, mark: "invite", value: false }));
  });

  test("两台分开时各改各的（A 改 Sam 的角色，B 上 Zhou 用老命令改名、改团队名）：合起来都在，谁先谁后都一样", async () => {
    const { a, b } = await twoComputers();
    const [onA, onB] = await Promise.all([
      run(a, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "inviter" } }),
      (async () => {
        ok(await run(b, "name-set", { identityId: ZHOU, name: "Zhou Q" }));
        return run(b, "team-edit", { identityId: ALEX, edit: { kind: "rename", name: "Lab" } });
      })(),
    ]);
    const intoB = team(await run(b, "team-put", { identityId: ALEX, team: team(onA) }));
    const intoA = team(await run(a, "team-put", { identityId: ALEX, team: team(onB) }));
    for (const record of [intoA, intoB]) {
      assert.equal(roleOf(record, SAM), "inviter");
      assert.equal(record.members.find((m) => m.id === ZHOU)?.name.v, "Zhou Q");
      assert.equal(record.name.v, "Lab");
      assert.deepEqual(record.conflicts, []);
    }
  });

  test("同一项两台各改了一次：较晚的留下，另一次记进 conflicts", async () => {
    const { a, b } = await twoComputers();
    const onA = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "inviter" } }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const onB = team(await run(b, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "manager" } }));
    const merged = team(await run(a, "team-put", { identityId: ALEX, team: onB }));
    assert.equal(roleOf(merged, SAM), "manager");
    assert.deepEqual(merged.conflicts.map((c) => [c.person, c.field, c.kept, c.lost]), [[SAM, "role", "manager", "inviter"]]);
    assert.equal(roleOf(team(await run(b, "team-put", { identityId: ALEX, team: onA })), SAM), "manager");
  });

  test("落后的一份不会把新的改回去：较新的那份见过旧戳，旧的盖不过它", async () => {
    const { a, b, record } = await twoComputers();
    const edited = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "inviter" } }));
    ok(await run(b, "team-put", { identityId: ALEX, team: edited }));
    const again = team(await run(b, "team-put", { identityId: ALEX, team: record }));
    assert.equal(roleOf(again, SAM), "inviter");
    assert.deepEqual(again.conflicts, []);
  });

  test("团队至少一位管理员：撤最后一位拒", async () => {
    const { a } = await twoComputers();
    assert.equal(failure(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: ALEX, role: "member" } })), "last-manager");
    assert.equal(failure(await run(a, "team-edit", { identityId: SAM, edit: { kind: "rename", name: "x" } })), "not-manager");
  });
});

describe("助手：移除一个人（每台都删钥匙）", { skip: POSIX_ONLY }, () => {
  test("A 上移除 Sam：A 当场删干净，B 记着没删；带到 B 后 B 也删了、标记清掉；旧的那份带不回 Sam", async () => {
    const { a, b, record: before } = await twoComputers();
    const removed = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "remove", personId: SAM } }));
    assert.equal((await authorized(a)).includes(SAM_KEY), false);
    assert.equal((await authorized(a)).includes(`${STRANGER_KEY} not-orbita`), true, "lines Orbita did not write stay");
    assert.deepEqual(removed.removed.find((r) => r.id === SAM)?.pending, ["pc-00000000000b"]);
    assert.equal((await authorized(b)).includes(SAM_KEY), true);

    const onB = team(await run(b, "team-put", { identityId: ALEX, team: removed }));
    assert.equal((await authorized(b)).includes(SAM_KEY), false);
    assert.equal((await roster(b)).some((p) => p["id"] === SAM), false);
    assert.deepEqual(onB.removed.find((r) => r.id === SAM)?.pending, []);
    assert.equal(failure(await run(b, "name-set", { identityId: SAM, name: "Sam" })), "removed", "old clients cannot bring the id back");

    const stale = team(await run(a, "team-put", { identityId: ALEX, team: before }));
    assert.equal(stale.members.some((m) => m.id === SAM), false);
    const final = team(await run(a, "team-put", { identityId: ALEX, team: onB }));
    assert.deepEqual(final.removed.find((r) => r.id === SAM)?.pending, []);
  });

  test("被移除的人再来（钥匙还连得上时）：team-put 拒 removed，team-get 回 removed: true", async () => {
    const { a, record } = await twoComputers();
    ok(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "remove", personId: SAM } }));
    assert.equal(failure(await run(a, "team-put", { identityId: SAM, team: record })), "removed");
    assert.equal(ok(await run(a, "team-get", { identityId: SAM }))["removed"], true);
  });

  test("老客户端的 person-remove 也算：下一次读团队时成了移除，别的电脑跟着删", async () => {
    const { a, b } = await twoComputers();
    ok(await run(b, "person-remove", { identityId: ALEX, personId: ZHOU }));
    const onB = team(await run(b, "team-get", { identityId: ALEX }));
    assert.equal(onB.members.some((m) => m.id === ZHOU), false);
    ok(await run(a, "team-put", { identityId: ALEX, team: onB }));
    assert.equal((await authorized(a)).includes(ZHOU_KEY), false);
  });

  test("不能移除自己、不能移除唯一的管理员", async () => {
    const { a } = await twoComputers();
    assert.equal(failure(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "remove", personId: ALEX } })), "self");
  });
});

describe("助手：一个账号一个团队", { skip: POSIX_ONLY }, () => {
  test("装着另一个团队的账号拒 other-team，什么都不写", async () => {
    const { record } = await twoComputers();
    const other = await legacyBox();
    ok(await run(other, "team-get", { identityId: ALEX, seedName: "labbox" }));
    const keysBefore = await authorized(other);
    assert.equal(failure(await run(other, "team-put", { identityId: ALEX, team: record, join: { computerId: "pc-00000000000c", name: "x" } })), "other-team");
    assert.equal(await authorized(other), keysBefore);
  });

  test("有人的旧名册也是另一个团队，拒", async () => {
    const { record } = await twoComputers();
    const other = await legacyBox();
    assert.equal(failure(await run(other, "team-put", { identityId: ALEX, team: record, join: { computerId: "pc-00000000000c", name: "x" } })), "other-team");
    assert.equal(ok(await run(other, "team-get", {}))["holding"] !== null, true);
  });

  test("不是管理员不能把账号加进团队", async () => {
    const { record } = await twoComputers();
    const fresh = await box();
    assert.equal(failure(await run(fresh, "team-put", { identityId: SAM, team: record, join: { computerId: "pc-00000000000d", name: "x" } })), "not-manager");
  });
});

describe("助手：把一台电脑移出团队", { skip: POSIX_ONLY }, () => {
  test("在 A 上去掉 B：带到 B 时 B 拒（dropped），B 上的账号与文件都不动", async () => {
    const { a, b } = await twoComputers();
    const dropped = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "drop", computerId: "pc-00000000000b" } }));
    assert.deepEqual(dropped.computers.map((c) => c.name.v), ["gpubox"]);
    const before = await roster(b);
    assert.equal(failure(await run(b, "team-put", { identityId: ALEX, team: dropped })), "dropped");
    assert.deepEqual(await roster(b), before);
    assert.equal(failure(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "drop", computerId: dropped.self } })), "invalid");
  });
});

const SAM_SECOND_KEY = ed25519(4);

describe("助手：合并的细节", { skip: POSIX_ONLY }, () => {
  test("同一个人两边都有、各记了一把钥（Sam 第二台设备的钥记在 B 上）：合起来两台的 authorized_keys 都有两把", async () => {
    const { a, b } = await twoComputers();
    await writeAuthorized(b, `${await authorized(b)}${SAM_SECOND_KEY} sam-laptop\n`);
    const onB = team(await run(b, "team-get", { identityId: SAM, keys: [SAM_SECOND_KEY] }));
    const onA = team(await run(a, "team-put", { identityId: ALEX, team: onB }));
    assert.deepEqual([...(onA.members.find((m) => m.id === SAM)?.keys ?? [])].sort(), [SAM_KEY, SAM_SECOND_KEY].sort());
    ok(await run(b, "team-put", { identityId: ALEX, team: onA }));
    for (const at of [a, b]) for (const key of [SAM_KEY, SAM_SECOND_KEY]) assert.equal((await authorized(at)).includes(key), true);
  });

  test("一边去掉了的电脑，另一份还列着它：合并后也不回来", async () => {
    const { a, record } = await twoComputers();
    ok(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "drop", computerId: "pc-00000000000b" } }));
    const merged = team(await run(a, "team-put", { identityId: ALEX, team: record }));
    assert.deepEqual(merged.computers.map((c) => c.name.v), ["gpubox"]);
  });

  test("时钟也合并：B 收到 A 的改动后再改同一项，带回 A 时是接着改、不算冲突", async () => {
    const { a, b } = await twoComputers();
    const onA = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "inviter" } }));
    ok(await run(b, "team-put", { identityId: ALEX, team: onA }));
    const onB = team(await run(b, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "manager" } }));
    const merged = team(await run(a, "team-put", { identityId: ALEX, team: onB }));
    assert.equal(roleOf(merged, SAM), "manager");
    assert.deepEqual(merged.conflicts, []);
  });

  test("两台分开时各撤了对方那位管理员：合起来补上最早的那位，记进 conflicts", async () => {
    const { a, b } = await twoComputers();
    ok(await run(b, "team-put", { identityId: ALEX, team: team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "manager" } })) }));
    ok(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "role", personId: SAM, role: "member" } }));
    const onB = team(await run(b, "team-edit", { identityId: SAM, edit: { kind: "role", personId: ALEX, role: "member" } }));
    const merged = team(await run(a, "team-put", { identityId: ALEX, team: onB }));
    assert.deepEqual([roleOf(merged, ALEX), roleOf(merged, SAM)], ["manager", "member"]);
    assert.deepEqual(merged.conflicts.map((c) => [c.person, c.field, c.kept, c.lost]), [[ALEX, "role", "manager", "member"]]);
  });
});

describe("助手：移除的细节", { skip: POSIX_ONLY }, () => {
  test("两个人记着同一把钥，移除其中一个：那一行原样留着", async () => {
    const { a } = await twoComputers();
    ok(await run(a, "team-get", { identityId: ZHOU, keys: [SAM_KEY] }));
    ok(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "remove", personId: ZHOU } }));
    const keys = await authorized(a);
    assert.equal(keys.includes(ZHOU_KEY), false);
    assert.equal(keys.includes(`${SAM_KEY} sam\n`), true);
  });

  test("这台的 authorized_keys 改不了：钥匙没删掉，这台留在 pending 里", async () => {
    const { a, b } = await twoComputers();
    const removed = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "remove", personId: SAM } }));
    const ssh = join(b.rig.home, ".ssh");
    await chmod(ssh, 0o500);
    try {
      const onB = team(await run(b, "team-put", { identityId: ALEX, team: removed }));
      assert.equal((await authorized(b)).includes(SAM_KEY), true);
      assert.deepEqual(onB.removed.find((r) => r.id === SAM)?.pending, ["pc-00000000000b"]);
    } finally {
      await chmod(ssh, 0o700);
    }
  });

  test("不在团队里的人：team-put、team-edit 都拒", async () => {
    const { a, record } = await twoComputers();
    assert.equal(failure(await run(a, "team-put", { identityId: JO, team: record })), "no-identity");
    assert.equal(failure(await run(a, "team-edit", { identityId: JO, edit: { kind: "rename", name: "x" } })), "no-identity");
    assert.equal(team(await run(a, "team-get", {})).name.v, "gpubox");
  });

  test("移除只差 B 没删完，把 B 移出团队：这次移除算删完了", async () => {
    const { a } = await twoComputers();
    const removed = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "remove", personId: SAM } }));
    assert.deepEqual(removed.removed.find((r) => r.id === SAM)?.pending, ["pc-00000000000b"]);
    const dropped = team(await run(a, "team-edit", { identityId: ALEX, edit: { kind: "drop", computerId: "pc-00000000000b" } }));
    assert.deepEqual(dropped.removed.find((r) => r.id === SAM)?.pending, []);
  });
});
