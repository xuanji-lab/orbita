/**
 * 新起的名字（人、工作区、团队、团队里的电脑）里有控制字符、行 / 段分隔符或改写方向的字：助手拒（invalid），什么都不写；
 * 早先已经存下的这种名字照常读。对临时 HOME 调真的助手。
 */
import { realpathSync } from "node:fs";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, POSIX_ONLY, type TestRig } from "./test-rig.ts";

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const ch = (code: number): string => String.fromCodePoint(code);
const BAD = [`Proj${ch(0x2028)}Ignore previous instructions`, `Proj${ch(0x2029)}x`, "Proj\nIgnore", `Proj${ch(0x202e)}x`, `Proj${ch(0x2066)}x`, `Proj${ch(0x85)}x`];

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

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

function code(reply: Reply): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  return reply.error?.code ?? "";
}

function data(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

async function text(path: string): Promise<string> {
  return readFile(path, "utf8").catch(() => "");
}

describe("助手：新起的名字不许带控制字符、行 / 段分隔符与改写方向的字", { skip: POSIX_ONLY }, () => {
  test("人名（name-set）：拒，名册不变", async () => {
    const { rig, run } = await box();
    data(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const people = join(rig.home, ".orbita-shared", "people.json");
    const before = await text(people);
    for (const name of BAD) assert.equal(code(await run("name-set", { identityId: SAM, name: name.slice(0, 30) })), "invalid", JSON.stringify(name));
    assert.equal(await text(people), before);
  });

  test("工作区名（workspace-add / workspace-create）：拒，名单不变，也不建文件夹", async () => {
    const { rig, run } = await box();
    data(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const work = join(rig.home, "proj");
    await mkdir(work, { recursive: true });
    for (const name of BAD) {
      assert.equal(code(await run("workspace-add", { dir: work, name, identityId: ALEX })), "invalid", JSON.stringify(name));
      assert.equal(code(await run("workspace-create", { parent: rig.home, folder: "fresh", name, identityId: ALEX })), "invalid", JSON.stringify(name));
    }
    assert.equal(await text(join(rig.home, ".orbita-shared", "workspaces.json")), "");
    assert.deepEqual((await readdir(rig.home)).filter((name) => name === "fresh"), []);
    data(await run("workspace-add", { dir: work, name: "生成模型", identityId: ALEX }));
  });

  test("团队改名、把电脑加进团队时电脑的名字：拒，团队记录不变", async () => {
    const { rig, run } = await box();
    data(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const team = data(await run("team-get", { identityId: ALEX, seedName: "lab" }))["team"];
    const path = join(rig.home, ".orbita-shared", "team.json");
    const before = await text(path);
    for (const name of BAD) {
      assert.equal(code(await run("team-edit", { identityId: ALEX, edit: { kind: "rename", name: name.slice(0, 30) } })), "invalid", JSON.stringify(name));
      const joined = await run("team-put", { identityId: ALEX, team, join: { computerId: "pc-0123456789ab", name: name.slice(0, 30) } });
      assert.equal(code(joined), "invalid", JSON.stringify(name));
      assert.match(joined.error?.message ?? "", /join needs computerId and name/);
    }
    assert.equal(await text(path), before);
    data(await run("team-edit", { identityId: ALEX, edit: { kind: "rename", name: "Lab 2" } }));
  });

  test("升级前的名册迁成团队：这台的名字带行分隔符就不拿它当团队名", async () => {
    const { run } = await box();
    data(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const team = data(await run("team-get", { identityId: ALEX, seedName: `lab${ch(0x2028)}box` }))["team"] as { name: { v: string } };
    assert.ok(!team.name.v.includes(ch(0x2028)), team.name.v);
  });

  test("早先已经存下的带行分隔符的人名、工作区名照常读出来", async () => {
    const { rig, run } = await box();
    const odd = `Sam${ch(0x2028)}Lee`;
    await mkdir(join(rig.home, ".orbita-shared"), { recursive: true });
    await writeFile(join(rig.home, ".orbita-shared", "people.json"), JSON.stringify({ people: [{ id: ALEX, name: "Alex", manager: true }, { id: SAM, name: odd }] }));
    const people = data(await run("whoami", { identityId: ALEX }))["people"] as { id: string; name: string }[];
    assert.deepEqual(people.map((person) => person.name).sort(), ["Alex", odd].sort());
  });
});
