/**
 * 助手脚本里头像图的那几条：真 python3 跑 HELPER_SOURCE，走 test-rig 的执行器（请求在 stdin 里），HOME 是 TMPDIR 下的临时目录。
 */
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PERSON_PICTURE_MAX_BYTES } from "../../shared/remote-pictures.ts";
import { HELPER_SOURCE } from "./helper.ts";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, type TestRig } from "./test-rig.ts";

let rig: TestRig | null = null;
let home = "";
let helperPath = "";
const rigs: TestRig[] = [];

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const STRANGER = "e".repeat(32);

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

beforeEach(async () => {
  rig = await makeTestRig();
  rigs.push(rig);
  home = rig.home;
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

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

function failed(reply: Reply): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  return reply.error?.code ?? "";
}

function png(seed: number, size = 64): Buffer {
  const bytes = Buffer.alloc(size, seed);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  return bytes;
}

function mark(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

async function listPeople(): Promise<{ id: string; name: string; picture?: string }[]> {
  return ok(await run("list", {}))["people"] as { id: string; name: string; picture?: string }[];
}

async function roster(): Promise<Record<string, unknown>[]> {
  return (JSON.parse(await readFile(join(home, ".orbita-shared", "people.json"), "utf8")) as { people: Record<string, unknown>[] }).people;
}

async function named(): Promise<void> {
  ok(await run("name-set", { identityId: ALEX, name: "Alex Lin" }));
  ok(await run("name-set", { identityId: SAM, name: "Sam Lee" }));
}

describe("助手：换我的图", () => {
  test("上限与客户端契约是同一个数", () => {
    assert.match(HELPER_SOURCE, new RegExp(`^MAX_PICTURE_BYTES = ${PERSON_PICTURE_MAX_BYTES}$`, "m"));
  });

  test("起过名的人换图：名册里记版本号，list 带上它，picture-get 回原样的字节；文件 0600", async () => {
    await named();
    const bytes = png(1);
    assert.deepEqual(ok(await run("picture-set", { identityId: SAM, data: bytes.toString("base64") })), { picture: mark(bytes) });
    const people = await listPeople();
    assert.equal(people.find((p) => p.id === SAM)?.picture, mark(bytes));
    assert.equal(people.find((p) => p.id === ALEX)?.picture, undefined);
    const got = ok(await run("picture-get", { ids: [SAM, ALEX] }))["pictures"] as { id: string; picture: string; data: string }[];
    assert.deepEqual(got, [{ id: SAM, picture: mark(bytes), data: bytes.toString("base64") }]);
    const file = join(home, ".orbita-shared", "pictures", SAM);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readFile(file), bytes);
    // 再换一张：版本号跟着变
    const next = png(2);
    ok(await run("picture-set", { identityId: SAM, data: next.toString("base64") }));
    assert.equal((await listPeople()).find((p) => p.id === SAM)?.picture, mark(next));
  });

  test("没在名册里的 id 换不了；不留文件", async () => {
    await named();
    assert.equal(failed(await run("picture-set", { identityId: STRANGER, data: png(1).toString("base64") })), "no-identity");
    assert.equal(failed(await run("picture-set", { identityId: "not-an-id", data: png(1).toString("base64") })), "invalid");
    assert.deepEqual(await readdir(join(home, ".orbita-shared", "pictures")).catch(() => []), []);
  });

  test("只收 PNG / JPEG / WebP 的文件头、不超上限、合法的 base64", async () => {
    await named();
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const gif = Buffer.from("GIF89a\u0001\u0000\u0001\u0000");
    const tooBig = png(3, PERSON_PICTURE_MAX_BYTES + 1);
    for (const data of [svg.toString("base64"), gif.toString("base64"), tooBig.toString("base64"), "not base64!!", "", 42]) {
      assert.equal(failed(await run("picture-set", { identityId: SAM, data })), "invalid");
    }
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]);
    const webp = Buffer.concat([Buffer.from("RIFF$\u0000\u0000\u0000WEBPVP8 "), Buffer.alloc(40, 9)]);
    const atCap = png(4, PERSON_PICTURE_MAX_BYTES);
    for (const data of [jpeg, webp, atCap]) ok(await run("picture-set", { identityId: SAM, data: data.toString("base64") }));
    assert.equal((await listPeople()).find((p) => p.id === SAM)?.picture, mark(atCap));
  });

  test("去掉我的图：版本号与文件一起没了", async () => {
    await named();
    ok(await run("picture-set", { identityId: ALEX, data: png(5).toString("base64") }));
    assert.deepEqual(ok(await run("picture-remove", { identityId: ALEX })), { picture: null });
    assert.equal((await listPeople()).find((p) => p.id === ALEX)?.picture, undefined);
    assert.equal((await roster()).find((e) => e["id"] === ALEX)?.["picture"], undefined);
    assert.deepEqual(await readdir(join(home, ".orbita-shared", "pictures")), []);
    assert.equal(failed(await run("picture-remove", { identityId: STRANGER })), "no-identity");
  });

  test("改名、设标记都不动图的版本号（名册里别的键原样留着）", async () => {
    await named();
    const bytes = png(6);
    ok(await run("picture-set", { identityId: SAM, data: bytes.toString("base64") }));
    ok(await run("name-set", { identityId: SAM, name: "Samantha" }));
    ok(await run("mark-set", { identityId: ALEX, personId: SAM, mark: "invite", value: true }));
    assert.equal((await listPeople()).find((p) => p.id === SAM)?.picture, mark(bytes));
  });

  test("名册里没有 picture 键（改版前的名册）：list 的每一条都不带它", async () => {
    await named();
    for (const person of await listPeople()) assert.equal("picture" in person, false);
  });
});

describe("助手：移除一个人连同他的图", () => {
  test("person-remove 删掉他的图文件；别人的图不动", async () => {
    await named();
    ok(await run("picture-set", { identityId: SAM, data: png(7).toString("base64") }));
    ok(await run("picture-set", { identityId: ALEX, data: png(8).toString("base64") }));
    ok(await run("person-remove", { identityId: ALEX, personId: SAM }));
    assert.deepEqual(await readdir(join(home, ".orbita-shared", "pictures")), [ALEX]);
    assert.deepEqual(ok(await run("picture-get", { ids: [SAM] }))["pictures"], []);
  });

  test("没人指着的图文件（老助手移除了人）不会被取走，下一次有人换图时删掉", async () => {
    await named();
    const dir = join(home, ".orbita-shared", "pictures");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, STRANGER), png(9));
    assert.deepEqual(ok(await run("picture-get", { ids: [STRANGER] }))["pictures"], []);
    ok(await run("picture-set", { identityId: ALEX, data: png(10).toString("base64") }));
    assert.deepEqual(await readdir(dir), [ALEX]);
  });
});

describe("助手：picture-get 只给检查过的字节", () => {
  test("名册记着版本号、但文件被换成了别的东西 / 软链 / 太大：不给", async () => {
    await named();
    ok(await run("picture-set", { identityId: SAM, data: png(11).toString("base64") }));
    ok(await run("picture-set", { identityId: ALEX, data: png(12).toString("base64") }));
    const dir = join(home, ".orbita-shared", "pictures");
    await writeFile(join(dir, SAM), "<svg/>");
    await writeFile(join(home, "secret.png"), png(13));
    await writeFile(join(dir, ALEX + ".x"), "");
    await rm(join(dir, ALEX));
    await symlink(join(home, "secret.png"), join(dir, ALEX));
    assert.deepEqual(ok(await run("picture-get", { ids: [SAM, ALEX] }))["pictures"], []);
    await rm(join(dir, ALEX));
    await writeFile(join(dir, ALEX), png(14, PERSON_PICTURE_MAX_BYTES + 10));
    assert.deepEqual(ok(await run("picture-get", { ids: [ALEX] }))["pictures"], []);
  });

  test("ids 不合法的跳过；太多拒", async () => {
    await named();
    ok(await run("picture-set", { identityId: SAM, data: png(15).toString("base64") }));
    const got = ok(await run("picture-get", { ids: ["../people.json", 7, SAM] }))["pictures"] as { id: string }[];
    assert.deepEqual(got.map((p) => p.id), [SAM]);
    assert.equal(failed(await run("picture-get", { ids: Array.from({ length: 65 }, () => SAM) })), "invalid");
    assert.equal(failed(await run("picture-get", { ids: SAM })), "invalid");
  });
});
