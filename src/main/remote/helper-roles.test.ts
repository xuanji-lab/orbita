/**
 * 助手脚本里名册标记的那几条（2026-12-24）：真 python3 跑 HELPER_SOURCE，走 test-rig 的执行器（生产同一条上传与调用路径，请求在 stdin 里），
 * HOME 指向 test-rig 在 TMPDIR 下建的临时目录。
 * - 第一个起名的人是管理员，之后起名的是成员；
 * - 改版前就有人、没记过管理员的名册：读的时候按起名先后补上一位并写回去，只定一次；
 * - 设上 / 去掉标记（管理员、可以邀请），最后一位管理员取消不了；两个标记互不牵连；
 * - 新老兼容：名册里多出来的键（标记、以后的字段）改名时原样留着；老版本助手追加的、不带标记的条目是成员。
 */
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, type TestRig } from "./test-rig.ts";

/** 每个测试一台干净的「互联电脑」（test-rig：生产同一条上传与调用路径，请求走 stdin） */
let rig: TestRig | null = null;
let home = "";
let helperPath = "";
const rigs: TestRig[] = [];

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const ZHOU = "c".repeat(32);

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

interface Member {
  id: string;
  name: string;
  manager: boolean;
  mayInvite: boolean;
  hasKey: boolean;
}

async function freshHome(): Promise<void> {
  rig = await makeTestRig();
  rigs.push(rig);
  home = rig.home;
  helperPath = await ensureHelper(rig.exec, "local");
}

beforeEach(freshHome);

after(async () => {
  for (const each of rigs) await each.cleanup();
});

/** 调一次助手，回它打印的那一行 JSON（失败也照原样回，测试要看错误码） */
async function run(cmd: string, args: Record<string, unknown>): Promise<Reply> {
  assert.ok(rig !== null);
  const result = await rig.exec({ target: "local", command: helperCommand(helperPath), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
  const line = result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
  try {
    return JSON.parse(line) as Reply;
  } catch {
    throw new Error(`helper printed no JSON: ${result.stdout}\n${result.stderr}`);
  }
}

function data(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.ok(typeof reply.data === "object" && reply.data !== null);
  return reply.data as Record<string, unknown>;
}

function members(reply: Reply): Member[] {
  return data(reply)["people"] as Member[];
}

function managers(list: Member[]): string[] {
  return list.filter((m) => m.manager).map((m) => m.name);
}

async function writeRoster(entries: unknown[]): Promise<void> {
  const dir = join(home, ".orbita-shared");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "people.json"), JSON.stringify({ people: entries }), "utf8");
}

async function readRoster(): Promise<Record<string, unknown>[]> {
  const raw = JSON.parse(await readFile(join(home, ".orbita-shared", "people.json"), "utf8")) as { people: Record<string, unknown>[] };
  return raw.people;
}

describe("助手：第一个起名的人是管理员", () => {
  test("空名册上第一个起名的是管理员；后来的是成员；改名不改角色", async () => {
    const first = members(await run("name-set", { identityId: ALEX, name: "Alex Lin" }));
    assert.deepEqual(first, [{ id: ALEX, name: "Alex Lin", manager: true, mayInvite: false, hasKey: false }]);
    const second = members(await run("name-set", { identityId: SAM, name: "Sam Lee" }));
    assert.deepEqual(second.map((m) => [m.name, m.manager]), [["Alex Lin", true], ["Sam Lee", false]]);
    const renamed = members(await run("name-set", { identityId: ALEX, name: "小林" }));
    assert.deepEqual(managers(renamed), ["小林"]);
    // 记在名册文件里，不是现算的
    assert.deepEqual((await readRoster()).map((e) => [e["id"], e["manager"] ?? null]), [[ALEX, true], [SAM, null]]);
    // probe 与 whoami 回同一份
    assert.deepEqual(managers(members(await run("whoami", { identityId: SAM }))), ["小林"]);
    assert.deepEqual(managers(members(await run("probe", { identityId: SAM }))), ["小林"]);
  });
});

describe("助手：改版前的名册补上一位管理员，只定一次", () => {
  test("没记过管理员：选 createdAt 最早的，写回名册；之后再读还是他", async () => {
    await writeRoster([
      { id: SAM, name: "Sam Lee", createdAt: 200, updatedAt: 200 },
      { id: ALEX, name: "Alex Lin", createdAt: 100, updatedAt: 900 },
      { id: ZHOU, name: "周航" },
    ]);
    const list = members(await run("probe", { identityId: SAM }));
    assert.deepEqual(managers(list), ["Alex Lin"]);
    assert.deepEqual(list.map((m) => m.name), ["Alex Lin", "Sam Lee", "周航"]);
    const stored = await readRoster();
    assert.equal(stored.find((e) => e["id"] === ALEX)?.["manager"], true);
    // 写下之后：哪怕有人起名更早的条目被手改进来，也不重新算
    stored.push({ id: "d".repeat(32), name: "Early Bird", createdAt: 1 });
    await writeRoster(stored);
    assert.deepEqual(managers(members(await run("whoami", {}))), ["Alex Lin"]);
  });

  test("一样早 / 都没记 createdAt：按名册里的先后；没记的排在记了的后面", async () => {
    await writeRoster([
      { id: SAM, name: "Sam Lee" },
      { id: ZHOU, name: "周航", createdAt: 50 },
      { id: ALEX, name: "Alex Lin", createdAt: 50 },
    ]);
    assert.deepEqual(managers(members(await run("whoami", {}))), ["周航"]);
    await freshHome();
    await writeRoster([{ id: SAM, name: "Sam Lee" }, { id: ALEX, name: "Alex Lin", createdAt: "yesterday" }]);
    assert.deepEqual(managers(members(await run("whoami", {}))), ["Sam Lee"]);
  });

  test("记着的管理员那一条坏了（名字不合法 / id 重复的后一条）：当没有管理员，重新补", async () => {
    await writeRoster([
      { id: SAM, name: "Sam Lee", createdAt: 300 },
      { id: SAM, name: "Sam again", createdAt: 1, manager: true },
      { id: ZHOU, name: "", createdAt: 2, manager: true },
      { id: ALEX, name: "Alex Lin", createdAt: 100 },
    ]);
    assert.deepEqual(managers(members(await run("whoami", {}))), ["Alex Lin"]);
  });

  test("名册写不进去：不报错，照同一条规矩现算", async () => {
    await writeRoster([{ id: SAM, name: "Sam Lee", createdAt: 9 }, { id: ALEX, name: "Alex Lin", createdAt: 3 }]);
    // 锁文件的位置被一个目录占着：打不开锁 = 写不进去（chmod 拦不住——助手每次先把自己这棵树的权限收回 0700）
    await mkdir(join(home, ".orbita-shared", "people.lock"));
    assert.deepEqual(managers(members(await run("whoami", {}))), ["Alex Lin"]);
    assert.equal((await readRoster()).some((e) => "manager" in e), false);
  });

  test("空名册不写文件、不补任何人", async () => {
    assert.deepEqual(members(await run("whoami", {})), []);
    await assert.rejects(readFile(join(home, ".orbita-shared", "people.json"), "utf8"));
  });
});

function marks(list: Member[]): string[] {
  return list.map((m) => `${m.name}${m.manager ? " 管理员" : ""}${m.mayInvite ? " 可以邀请" : ""}`);
}

describe("助手：设上 / 去掉标记", () => {
  test("设为、取消管理员；最后一位取消不了；点的人要有名字，还得是管理员", async () => {
    await run("name-set", { identityId: ALEX, name: "Alex Lin" });
    await run("name-set", { identityId: SAM, name: "Sam Lee" });
    const promoted = members(await run("mark-set", { identityId: ALEX, personId: SAM, mark: "manager", value: true }));
    assert.deepEqual(managers(promoted), ["Alex Lin", "Sam Lee"]);
    // 已经是：再设一次不出错
    assert.deepEqual(managers(members(await run("mark-set", { identityId: ALEX, personId: SAM, mark: "manager", value: true }))), ["Alex Lin", "Sam Lee"]);
    // 管理员可以取消自己（还剩一位）
    assert.deepEqual(managers(members(await run("mark-set", { identityId: ALEX, personId: ALEX, mark: "manager", value: false }))), ["Sam Lee"]);
    assert.equal((await readRoster()).find((e) => e["id"] === ALEX)?.["manager"], undefined);
    const last = await run("mark-set", { identityId: SAM, personId: SAM, mark: "manager", value: false });
    assert.equal(last.ok, false);
    assert.equal(last.error?.code, "last-manager");
    assert.deepEqual(managers(members(await run("whoami", {}))), ["Sam Lee"]);
    // 取消了的人不能再改（界面过期了），要另一位管理员设回来
    assert.equal((await run("mark-set", { identityId: ALEX, personId: ALEX, mark: "manager", value: true })).error?.code, "not-manager");
    assert.deepEqual(managers(members(await run("mark-set", { identityId: SAM, personId: ALEX, mark: "manager", value: true }))), ["Alex Lin", "Sam Lee"]);
    // 取消一个本来就不是管理员的人：什么都不变
    await run("name-set", { identityId: ZHOU, name: "周航" });
    assert.deepEqual(managers(members(await run("mark-set", { identityId: ALEX, personId: ZHOU, mark: "manager", value: false }))), ["Alex Lin", "Sam Lee"]);
  });

  test("可以邀请：设上记在名册里，去掉就没了；不受最后一位管理员的限制", async () => {
    await run("name-set", { identityId: ALEX, name: "Alex Lin" });
    await run("name-set", { identityId: SAM, name: "Sam Lee" });
    assert.deepEqual(marks(members(await run("mark-set", { identityId: ALEX, personId: SAM, mark: "invite", value: true }))), ["Alex Lin 管理员", "Sam Lee 可以邀请"]);
    assert.equal((await readRoster()).find((e) => e["id"] === SAM)?.["invite"], true);
    // probe / whoami 读到同一份
    assert.deepEqual(marks(members(await run("probe", { identityId: SAM }))), ["Alex Lin 管理员", "Sam Lee 可以邀请"]);
    assert.deepEqual(marks(members(await run("mark-set", { identityId: ALEX, personId: SAM, mark: "invite", value: false }))), ["Alex Lin 管理员", "Sam Lee"]);
    assert.equal("invite" in ((await readRoster()).find((e) => e["id"] === SAM) ?? {}), false);
    // 唯一的管理员给自己设上 / 去掉可以邀请：照办（只有 manager 有最后一位的限制）
    assert.deepEqual(marks(members(await run("mark-set", { identityId: ALEX, personId: ALEX, mark: "invite", value: true }))), ["Alex Lin 管理员 可以邀请", "Sam Lee"]);
    assert.deepEqual(marks(members(await run("mark-set", { identityId: ALEX, personId: ALEX, mark: "invite", value: false }))), ["Alex Lin 管理员", "Sam Lee"]);
  });

  test("两个标记互不牵连：有可以邀请的人设为管理员、再取消，可以邀请还在；没有的取消后也不会多出来", async () => {
    await run("name-set", { identityId: ALEX, name: "Alex Lin" });
    await run("name-set", { identityId: SAM, name: "Sam Lee" });
    await run("name-set", { identityId: ZHOU, name: "周航" });
    await run("mark-set", { identityId: ALEX, personId: SAM, mark: "invite", value: true });
    await run("mark-set", { identityId: ALEX, personId: SAM, mark: "manager", value: true });
    await run("mark-set", { identityId: ALEX, personId: ZHOU, mark: "manager", value: true });
    assert.deepEqual(marks(members(await run("whoami", {}))), ["Alex Lin 管理员", "Sam Lee 管理员 可以邀请", "周航 管理员"]);
    await run("mark-set", { identityId: ALEX, personId: SAM, mark: "manager", value: false });
    const after = members(await run("mark-set", { identityId: ALEX, personId: ZHOU, mark: "manager", value: false }));
    assert.deepEqual(marks(after), ["Alex Lin 管理员", "Sam Lee 可以邀请", "周航"]);
  });

  test("成员设标记、移除人都拒（not-manager）：名册、移除名单、authorized_keys 一个字节都不动", async () => {
    const field = (bytes: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, bytes.length]), bytes]);
    const key = `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(Buffer.alloc(32, 7))]).toString("base64")}`;
    await writeRoster([
      { id: ALEX, name: "Alex Lin", createdAt: 1, manager: true },
      { id: SAM, name: "Sam Lee", createdAt: 2, invite: true },
      { id: ZHOU, name: "周航", createdAt: 3, keys: [key] },
    ]);
    await writeFile(join(home, ".orbita-shared", "removed.json"), JSON.stringify({ removed: [{ id: "d".repeat(32), name: "jordan", removedAt: 1 }] }));
    await mkdir(join(home, ".ssh"), { recursive: true });
    await writeFile(join(home, ".ssh", "authorized_keys"), `${key} zhou\n`);
    const files = ["people.json", "removed.json"].map((name) => join(home, ".orbita-shared", name)).concat(join(home, ".ssh", "authorized_keys"));
    const before = await Promise.all(files.map((file) => readFile(file)));
    for (const args of [
      { personId: SAM, mark: "manager", value: true },
      { personId: SAM, mark: "manager", value: false },
      { personId: ZHOU, mark: "invite", value: true },
      { personId: ALEX, mark: "manager", value: false },
    ]) {
      assert.equal((await run("mark-set", { identityId: SAM, ...args })).error?.code, "not-manager", JSON.stringify(args));
    }
    assert.equal((await run("person-remove", { identityId: SAM, personId: ZHOU })).error?.code, "not-manager");
    assert.equal((await run("person-remove", { identityId: SAM, personId: ALEX })).error?.code, "not-manager");
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file))), before);
  });

  test("改版前的名册（没记过管理员）：起名最早的人第一次就能设标记，补上的管理员同时写下", async () => {
    await writeRoster([
      { id: SAM, name: "Sam Lee", createdAt: 20 },
      { id: ALEX, name: "Alex Lin", createdAt: 10 },
    ]);
    assert.equal((await run("mark-set", { identityId: SAM, personId: SAM, mark: "invite", value: true })).error?.code, "not-manager");
    assert.deepEqual(marks(members(await run("mark-set", { identityId: ALEX, personId: SAM, mark: "invite", value: true }))), ["Alex Lin 管理员", "Sam Lee 可以邀请"]);
    assert.equal((await readRoster()).find((e) => e["id"] === ALEX)?.["manager"], true);
  });

  test("没起名的人、不在名册里的人、坏入参都拒", async () => {
    await run("name-set", { identityId: ALEX, name: "Alex Lin" });
    assert.equal((await run("mark-set", { identityId: SAM, personId: ALEX, mark: "manager", value: true })).error?.code, "no-identity");
    assert.equal((await run("mark-set", { identityId: ALEX, personId: ZHOU, mark: "invite", value: true })).error?.code, "not-found");
    assert.equal((await run("mark-set", { identityId: ALEX, personId: "Alex", mark: "manager", value: true })).error?.code, "invalid");
    assert.equal((await run("mark-set", { identityId: ALEX, personId: ALEX, mark: "manager", value: "no" })).error?.code, "invalid");
    assert.equal((await run("mark-set", { identityId: ALEX, personId: ALEX, mark: "owner", value: true })).error?.code, "invalid");
    assert.deepEqual(await readRoster(), (await readRoster()).filter((e) => e["id"] === ALEX));
  });
});

describe("助手：新老客户端混用", () => {
  test("名册条目里不认识的键改名时原样留着；老助手追加的、不带标记的条目是成员", async () => {
    await writeRoster([{ id: ALEX, name: "Alex Lin", createdAt: 10, updatedAt: 10, manager: true, invite: true, futureField: { x: 1 } }]);
    // 老版本助手起名：只追加 id / name / createdAt / updatedAt（同它的 name-set）
    const stored = await readRoster();
    stored.push({ id: SAM, name: "Sam Lee", createdAt: 20, updatedAt: 20 });
    await writeRoster(stored);
    assert.deepEqual(managers(members(await run("whoami", {}))), ["Alex Lin"]);
    await run("name-set", { identityId: ALEX, name: "Alex L" });
    const after = await readRoster();
    assert.deepEqual(after[0], { id: ALEX, name: "Alex L", createdAt: 10, updatedAt: after[0]?.["updatedAt"], manager: true, invite: true, futureField: { x: 1 } });
  });

  test("list 回的名册形状不变（只有 id 与名字）：老客户端的署名照旧", async () => {
    await run("name-set", { identityId: ALEX, name: "Alex Lin" });
    assert.deepEqual(data(await run("list", { identityId: ALEX }))["people"], [{ id: ALEX, name: "Alex Lin" }]);
  });
});
