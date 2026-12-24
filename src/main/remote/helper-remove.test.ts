/**
 * 助手脚本里「记下每个人的公钥」与「移除一个人」（2026-12-24）：真 python3 跑 HELPER_SOURCE，走 test-rig 的执行器
 * （生产同一条上传与调用路径，请求在 stdin 里）。
 *
 * 这些测试会读写 ~/.ssh/authorized_keys：HOME 恒为 test-rig 用 mkdtemp 在 os.tmpdir()（即 TMPDIR）下新建的目录——
 * 助手只认 os.path.expanduser("~")，执行器的 env 里 HOME 就是它，这台机器真正的 ~/.ssh 碰不到。beforeEach 先核对一遍。
 */
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, type TestRig } from "./test-rig.ts";

let rig: TestRig | null = null;
let home = "";
let helperPath = "";
const rigs: TestRig[] = [];

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const ZHOU = "c".repeat(32);
const JORDAN = "d".repeat(32);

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

beforeEach(async () => {
  rig = await makeTestRig();
  rigs.push(rig);
  home = rig.home;
  assert.ok(home.startsWith(tmpdir()) && !home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${home}`);
  helperPath = await ensureHelper(rig.exec, "local");
});

after(async () => {
  for (const each of rigs) await each.cleanup();
});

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

/** SSH 线格式的一个字段 */
function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** 一把合格的（假的）ed25519 公钥：类型 + 本体 */
function ed25519(seed: number): string {
  const blob = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(Buffer.alloc(32, seed))]);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}

/** 一把合格的（假的）rsa 公钥 */
function rsa(seed: number): string {
  const blob = Buffer.concat([field(Buffer.from("ssh-rsa")), field(Buffer.from([1, 0, 1])), field(Buffer.alloc(257, seed))]);
  return `ssh-rsa ${blob.toString("base64")}`;
}

const SAM_KEY = ed25519(1);
const SAM_OLD_KEY = rsa(2);
const ALEX_KEY = ed25519(3);
const SHARED_KEY = ed25519(4);
const STRANGER_KEY = ed25519(5);

function authorizedPath(): string {
  return join(home, ".ssh", "authorized_keys");
}

async function writeAuthorized(content: string, mode = 0o600): Promise<void> {
  await mkdir(join(home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(authorizedPath(), content, { mode });
  await chmod(authorizedPath(), mode);
}

async function readRoster(): Promise<Record<string, unknown>[]> {
  const raw = JSON.parse(await readFile(join(home, ".orbita-shared", "people.json"), "utf8")) as { people: Record<string, unknown>[] };
  return raw.people;
}

async function writeRoster(entries: unknown[]): Promise<void> {
  const dir = join(home, ".orbita-shared");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "people.json"), JSON.stringify({ people: entries }), "utf8");
}

/** 一份像样的 authorized_keys：注释、空行、选项前缀（带引号里的空格）、CRLF 行、没有换行的末行 */
function realistic(): string {
  return [
    "# managed by hand",
    `${ALEX_KEY} alex@laptop`,
    "",
    `command="/usr/bin/rrsync -ro /srv/a b",from="10.0.0.0/8" ${SAM_KEY} sam@desk`,
    `${STRANGER_KEY} someone-else`,
    `${SAM_OLD_KEY} sam@old-laptop\r`,
    `   ${SHARED_KEY} team-laptop`,
    `# ${SAM_KEY} a commented-out copy stays`,
    `no-pty ${SAM_KEY}`,
  ].join("\n");
}

describe("助手：记下每个人的公钥", () => {
  test("起名时报来的公钥里只记 authorized_keys 里有的那几把，只存类型 + 本体；客户端只看到 hasKey", async () => {
    await writeAuthorized(`${SAM_KEY} sam@desk\n`);
    const list = members(await run("name-set", { identityId: SAM, name: "Sam Lee", keys: [`${SAM_KEY} sam@desk`, ALEX_KEY, "not a key"] }));
    assert.deepEqual(list, [{ id: SAM, name: "Sam Lee", manager: true, mayInvite: false, hasKey: true }]);
    assert.deepEqual((await readRoster())[0]?.["keys"], [SAM_KEY]);
    const raw = JSON.stringify(data(await run("whoami", { identityId: SAM })));
    assert.equal(raw.includes(SAM_KEY.split(" ")[1] ?? "?"), false, "public keys are not shipped to clients");
  });

  test("之后连上（probe / whoami）报来的新钥补记，已记的不重复；不在名册里的人报来的不记", async () => {
    await writeAuthorized(`${SAM_KEY}\n${SAM_OLD_KEY}\n`);
    await run("name-set", { identityId: SAM, name: "Sam Lee" });
    assert.equal((await readRoster())[0]?.["keys"], undefined);
    await run("probe", { identityId: SAM, keys: [SAM_KEY] });
    await run("whoami", { identityId: SAM, keys: [SAM_KEY, SAM_OLD_KEY] });
    await run("probe", { identityId: SAM, keys: [SAM_KEY] });
    assert.deepEqual((await readRoster())[0]?.["keys"], [SAM_KEY, SAM_OLD_KEY]);
    await run("probe", { identityId: ZHOU, keys: [SAM_KEY] });
    assert.equal((await readRoster()).length, 1);
  });

  test("没有 authorized_keys：一把也不记，不报错", async () => {
    const list = members(await run("name-set", { identityId: SAM, name: "Sam Lee", keys: [SAM_KEY] }));
    assert.equal(list[0]?.hasKey, false);
  });

  test("报来的太多只看前 8 条", async () => {
    const many = Array.from({ length: 12 }, (_, index) => ed25519(100 + index));
    await writeAuthorized(`${many.join("\n")}\n`);
    await run("name-set", { identityId: SAM, name: "Sam Lee", keys: many });
    assert.deepEqual((await readRoster())[0]?.["keys"], many.slice(0, 8).sort());
  });
});

async function team(): Promise<void> {
  // Alex 管理员；Sam 记着两把（一把带选项前缀出现两次）；周航 也记着那把共用的；jordan 什么都没记
  await writeRoster([
    { id: ALEX, name: "Alex Lin", createdAt: 1, manager: true, keys: [ALEX_KEY] },
    { id: SAM, name: "Sam Lee", createdAt: 2, invite: true, keys: [SAM_KEY, SAM_OLD_KEY, SHARED_KEY] },
    { id: ZHOU, name: "周航", createdAt: 3, keys: [SHARED_KEY] },
    { id: JORDAN, name: "jordan", createdAt: 4 },
  ]);
}

describe("助手：移除一个人", () => {
  test("只删钥匙等于他名下、且没记在留下的人名下的行；别的行逐字节原样、顺序不变；权限不变；原内容留一份备份", async () => {
    await team();
    const before = realistic();
    await writeAuthorized(before, 0o640);
    const reply = data(await run("person-remove", { identityId: ALEX, personId: SAM }));
    // 删了 3 行；他和周航共用的那把还在文件里，照实说「没全删」
    assert.deepEqual(reply["keys"], { state: "shared", count: 3 });
    assert.deepEqual((reply["people"] as Member[]).map((m) => m.name), ["Alex Lin", "jordan", "周航"]);
    const expected = [
      "# managed by hand",
      `${ALEX_KEY} alex@laptop`,
      "",
      `${STRANGER_KEY} someone-else`,
      `   ${SHARED_KEY} team-laptop`,
      `# ${SAM_KEY} a commented-out copy stays`,
      "",
    ].join("\n");
    assert.equal(await readFile(authorizedPath(), "utf8"), expected);
    assert.equal((await stat(authorizedPath())).mode & 0o777, 0o640);
    const backup = join(home, ".ssh", "authorized_keys.orbita-backup");
    assert.equal(await readFile(backup, "utf8"), before);
    assert.equal((await stat(backup)).mode & 0o777, 0o600);
  });

  test("CRLF 行与没有换行的末行：删掉的就是那一整行，留下的行尾一字不改", async () => {
    await team();
    await writeAuthorized(`${ALEX_KEY}\r\n${SAM_OLD_KEY} x\r\n${STRANGER_KEY}\r\n${SAM_KEY}`);
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"], { state: "deleted", count: 2 });
    assert.equal(await readFile(authorizedPath(), "utf8"), `${ALEX_KEY}\r\n${STRANGER_KEY}\r\n`);
  });

  test("按钥匙本体认，不看注释：注释写着他的名字、钥匙是别人的，不删", async () => {
    await team();
    await writeAuthorized(`${STRANGER_KEY} Sam Lee\n${SAM_KEY} unrelated-comment\n`);
    data(await run("person-remove", { identityId: ALEX, personId: SAM }));
    assert.equal(await readFile(authorizedPath(), "utf8"), `${STRANGER_KEY} Sam Lee\n`);
  });

  test("只有共用的那把：一行不删，说共用没删（不说删了、也不说没找到）", async () => {
    await writeRoster([
      { id: ALEX, name: "Alex Lin", manager: true },
      { id: SAM, name: "Sam Lee", keys: [SHARED_KEY] },
      { id: ZHOU, name: "周航", keys: [SHARED_KEY] },
    ]);
    await writeAuthorized(`${SHARED_KEY}\n`);
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"], { state: "shared", count: 0 });
    assert.equal(await readFile(authorizedPath(), "utf8"), `${SHARED_KEY}\n`);
  });

  test("名册里没为他记过钥匙：名字照样去掉，authorized_keys 不动", async () => {
    await team();
    await writeAuthorized(realistic());
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: JORDAN }))["keys"], { state: "none-recorded" });
    assert.equal(await readFile(authorizedPath(), "utf8"), realistic());
    assert.equal((await readRoster()).some((e) => e["id"] === JORDAN), false);
  });

  test("authorized_keys 不在：名字去掉，说没找到，也不新建文件", async () => {
    await team();
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"], { state: "none-found" });
    await assert.rejects(readFile(authorizedPath(), "utf8"));
  });

  test("authorized_keys 写不进去：名字照样去掉，照实说失败与原话，文件不动", async () => {
    await team();
    await writeAuthorized(realistic());
    await chmod(join(home, ".ssh"), 0o500);
    try {
      const keys = data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"] as { state: string; detail?: string };
      assert.equal(keys.state, "failed");
      assert.ok((keys.detail ?? "").length > 0);
    } finally {
      await chmod(join(home, ".ssh"), 0o700);
    }
    assert.equal(await readFile(authorizedPath(), "utf8"), realistic());
    assert.equal((await readRoster()).some((e) => e["id"] === SAM), false);
  });

  test("authorized_keys 本身只读（0400）：照样整份替换，权限还是 0400", async () => {
    await team();
    await writeAuthorized(`${SAM_KEY}\n${ALEX_KEY}\n`, 0o400);
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"], { state: "deleted", count: 1 });
    assert.equal(await readFile(authorizedPath(), "utf8"), `${ALEX_KEY}\n`);
    assert.equal((await stat(authorizedPath())).mode & 0o777, 0o400);
  });

  test("不能移除自己、成员点的、不在名册里的、没起名的人点的、坏入参，都拒且什么都不动", async () => {
    await team();
    await writeAuthorized(realistic());
    assert.equal((await run("person-remove", { identityId: ALEX, personId: ALEX })).error?.code, "self");
    assert.equal((await run("person-remove", { identityId: SAM, personId: ALEX })).error?.code, "not-manager");
    assert.equal((await run("person-remove", { identityId: ALEX, personId: "e".repeat(32) })).error?.code, "not-found");
    assert.equal((await run("person-remove", { identityId: "e".repeat(32), personId: SAM })).error?.code, "no-identity");
    assert.equal((await run("person-remove", { identityId: ALEX, personId: "Sam" })).error?.code, "invalid");
    assert.equal((await readRoster()).length, 4);
    assert.equal(await readFile(authorizedPath(), "utf8"), realistic());
  });

  test("他名下那把正是点移除的人此刻在用的（我名下没记）：那一行逐字节留着，人照样移除，说没删；那把记到我名下", async () => {
    await writeRoster([
      { id: ALEX, name: "Alex Lin", createdAt: 1, manager: true },
      { id: SAM, name: "Sam Lee", createdAt: 2, keys: [SAM_KEY] },
    ]);
    const before = `${ALEX_KEY} alex@laptop\nfrom="10.0.0.0/8" ${SAM_KEY} team-laptop\r\n`;
    await writeAuthorized(before);
    const reply = data(await run("person-remove", { identityId: ALEX, personId: SAM, keys: [SAM_KEY] }));
    assert.deepEqual(reply["keys"], { state: "shared", count: 0 });
    assert.deepEqual((reply["people"] as Member[]).map((m) => m.name), ["Alex Lin"]);
    assert.equal(await readFile(authorizedPath(), "utf8"), before);
    await assert.rejects(stat(`${authorizedPath()}.orbita-backup`));
    const roster = await readRoster();
    assert.equal(roster.some((e) => e["id"] === SAM), false);
    assert.deepEqual(roster.find((e) => e["id"] === ALEX)?.["keys"], [SAM_KEY]);
  });

  test("我名下已记满 8 把、记不进那把在用的：照样不删", async () => {
    const full = Array.from({ length: 8 }, (_, index) => ed25519(40 + index));
    await writeRoster([
      { id: ALEX, name: "Alex Lin", createdAt: 1, manager: true, keys: full },
      { id: SAM, name: "Sam Lee", createdAt: 2, keys: [SAM_KEY] },
    ]);
    await writeAuthorized(`${SAM_KEY}\n`);
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: SAM, keys: [SAM_KEY] }))["keys"], { state: "shared", count: 0 });
    assert.equal(await readFile(authorizedPath(), "utf8"), `${SAM_KEY}\n`);
  });

  test("没有要删的行：不重写文件（同一个 inode）、不留备份", async () => {
    await team();
    await writeAuthorized(`${ALEX_KEY}\n${STRANGER_KEY}\n`);
    const inode = (await stat(authorizedPath())).ino;
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"], { state: "none-found" });
    assert.equal((await stat(authorizedPath())).ino, inode);
    await assert.rejects(stat(`${authorizedPath()}.orbita-backup`));
  });

  test("留下的人里名册条目坏了（名字不合法）、但记着同一把：也算有人在用，不删", async () => {
    await writeRoster([
      { id: ALEX, name: "Alex Lin", createdAt: 1, manager: true },
      { id: SAM, name: "Sam Lee", createdAt: 2, keys: [SAM_KEY, SHARED_KEY] },
      { id: ZHOU, name: "", createdAt: 3, keys: [SHARED_KEY] },
    ]);
    await writeAuthorized(`${SAM_KEY}\n${SHARED_KEY}\n`);
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"], { state: "shared", count: 1 });
    assert.equal(await readFile(authorizedPath(), "utf8"), `${SHARED_KEY}\n`);
  });

  test("authorized_keys 太大：说失败，文件一个字节不动，人照样移除", async () => {
    await team();
    const big = `${SAM_KEY}\n${"#".repeat(1_048_600)}\n`;
    await writeAuthorized(big);
    const keys = data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"] as { state: string };
    assert.equal(keys.state, "failed");
    assert.equal(await readFile(authorizedPath(), "utf8"), big);
    await assert.rejects(stat(`${authorizedPath()}.orbita-backup`));
    assert.equal((await readRoster()).some((e) => e["id"] === SAM), false);
  });

  test("authorized_keys 是符号链接：链接原样留着，行从它指向的文件里删，备份在那个文件旁边", async () => {
    await team();
    const realDir = join(home, "keys");
    await mkdir(realDir, { recursive: true, mode: 0o700 });
    const real = join(realDir, "ak");
    await writeFile(real, `${ALEX_KEY}\n${SAM_KEY}\n`, { mode: 0o600 });
    await mkdir(join(home, ".ssh"), { recursive: true, mode: 0o700 });
    await symlink(real, authorizedPath());
    assert.deepEqual(data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"], { state: "deleted", count: 1 });
    assert.ok((await lstat(authorizedPath())).isSymbolicLink());
    assert.equal(await readlink(authorizedPath()), real);
    assert.equal(await readFile(real, "utf8"), `${ALEX_KEY}\n`);
    assert.equal(await readFile(`${real}.orbita-backup`, "utf8"), `${ALEX_KEY}\n${SAM_KEY}\n`);
    await assert.rejects(lstat(`${authorizedPath()}.orbita-backup`));
  });

  test("符号链接指向的文件所在目录写不进去：说失败，链接与文件都不动", async () => {
    await team();
    const realDir = join(home, "keys");
    await mkdir(realDir, { recursive: true, mode: 0o700 });
    const real = join(realDir, "ak");
    await writeFile(real, `${SAM_KEY}\n`, { mode: 0o600 });
    await mkdir(join(home, ".ssh"), { recursive: true, mode: 0o700 });
    await symlink(real, authorizedPath());
    await chmod(realDir, 0o500);
    try {
      const keys = data(await run("person-remove", { identityId: ALEX, personId: SAM }))["keys"] as { state: string };
      assert.equal(keys.state, "failed");
    } finally {
      await chmod(realDir, 0o700);
    }
    assert.equal(await readlink(authorizedPath()), real);
    assert.equal(await readFile(real, "utf8"), `${SAM_KEY}\n`);
  });

  test("还有别的管理员时可以移除一位管理员", async () => {
    await writeRoster([
      { id: ALEX, name: "Alex Lin", manager: true },
      { id: SAM, name: "Sam Lee", manager: true },
    ]);
    assert.deepEqual(
      members(await run("person-remove", { identityId: ALEX, personId: SAM })).map((m) => [m.name, m.manager]),
      [["Alex Lin", true]],
    );
  });

  test("移除之后：不再列、认领不到、他的旧 id 不能再起名，名字空出来给新身份；过去的会话照样署他的名字", async () => {
    await team();
    // Sam 过去开过一条会话（owners.json 记着他）
    const sid = "11111111-2222-4333-8444-555555555555";
    await writeFile(join(home, ".orbita-shared", "owners.json"), JSON.stringify({ owners: [{ sessionId: sid, id: SAM, at: 1 }] }));
    const projects = join(home, ".claude", "projects", "-proj");
    await mkdir(projects, { recursive: true });
    await mkdir(join(home, "proj"), { recursive: true });
    await writeFile(
      join(projects, `${sid}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: join(home, "proj"), message: { role: "user", content: "fix the OOM" } })}\n`,
    );
    await run("workspace-add", { identityId: ALEX, dir: join(home, "proj"), name: "proj" });
    data(await run("person-remove", { identityId: ALEX, personId: SAM }));

    const who = data(await run("whoami", { identityId: SAM }));
    assert.equal(who["me"], null);
    assert.equal(who["removed"], true);
    assert.equal((who["people"] as Member[]).some((m) => m.id === SAM), false);
    assert.equal(data(await run("probe", { identityId: SAM }))["removed"], true);
    assert.equal(data(await run("whoami", { identityId: ALEX }))["removed"], false);
    assert.equal((await run("name-set", { identityId: SAM, name: "Sam Lee" })).error?.code, "removed");
    assert.equal((await run("workspace-add", { identityId: SAM, dir: join(home, "proj"), name: "x" })).error?.code, "no-identity");

    const listed = data(await run("list", { identityId: ALEX }));
    assert.deepEqual(listed["people"], [
      { id: ALEX, name: "Alex Lin" },
      { id: JORDAN, name: "jordan" },
      { id: ZHOU, name: "周航" },
    ]);
    assert.deepEqual(listed["former"], [{ id: SAM, name: "Sam Lee" }]);
    const sessions = (listed["workspaces"] as { sessions: { id: string; author: unknown }[] }[])[0]?.sessions ?? [];
    assert.deepEqual(sessions.find((item) => item.id === sid)?.author, { id: SAM, name: "Sam Lee" });

    // 重新邀请：新身份、同一个名字
    const NEW = "f".repeat(32);
    assert.deepEqual(
      members(await run("name-set", { identityId: NEW, name: "Sam Lee" })).map((m) => m.name),
      ["Alex Lin", "jordan", "Sam Lee", "周航"],
    );
  });
});
