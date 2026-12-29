/**
 * ~/.orbita-shared 里的名单文件在、却读不出或解不开：写它的命令失败（unreadable-file），原件一个字节都不动；
 * 不在照旧当空。对临时 HOME 调真的助手。
 */
import { realpathSync } from "node:fs";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, POSIX_ONLY, type TestRig } from "./test-rig.ts";

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const GARBAGE = '{"people": [{"id": "' + "a".repeat(32) + '", "name": "Alex"'; // 写到一半的样子

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

const rigs: TestRig[] = [];
after(async () => {
  for (const each of rigs) await each.cleanup();
});

async function box(): Promise<{ rig: TestRig; shared: string; run: (cmd: string, args: Record<string, unknown>) => Promise<Reply> }> {
  const rig = await makeTestRig();
  rigs.push(rig);
  assert.ok(rig.home.startsWith(realpathSync(tmpdir())) && !rig.home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${rig.home}`);
  const helper = await ensureHelper(rig.exec, "local");
  const run = async (cmd: string, args: Record<string, unknown>): Promise<Reply> => {
    const result = await rig.exec({ target: "local", command: helperCommand(helper), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
    return JSON.parse(result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "") as Reply;
  };
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  return { rig, shared, run };
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

function unreadable(reply: Reply, file: string): void {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, "unreadable-file", JSON.stringify(reply));
  assert.ok(reply.error?.message.includes(file), reply.error?.message);
}

async function snapshot(path: string): Promise<{ bytes: string; mtime: number }> {
  return { bytes: await readFile(path, "utf8"), mtime: (await stat(path)).mtimeMs };
}

describe("助手：读不出的名单文件不当空、不被盖掉", { skip: POSIX_ONLY }, () => {
  test("people.json 解不开：起名、改标记、移除人都失败，原件不动；列表也直说读不出", async () => {
    const { shared, run } = await box();
    const path = join(shared, "people.json");
    await writeFile(path, GARBAGE);
    const before = await snapshot(path);
    unreadable(await run("name-set", { identityId: SAM, name: "Sam" }), "people.json");
    unreadable(await run("whoami", { identityId: ALEX }), "people.json");
    unreadable(await run("list", { identityId: ALEX }), "people.json");
    assert.deepEqual(await snapshot(path), before);
  });

  test("people.json 骨架不对（people 不是数组）：同样失败，不重建", async () => {
    const { shared, run } = await box();
    const path = join(shared, "people.json");
    await writeFile(path, JSON.stringify({ people: { id: ALEX } }));
    const before = await snapshot(path);
    unreadable(await run("name-set", { identityId: SAM, name: "Sam" }), "people.json");
    assert.deepEqual(await snapshot(path), before);
  });

  test("people.json 在却打不开（这里是一个文件夹占着那个名字）：失败，不动它", async () => {
    const { shared, run } = await box();
    const path = join(shared, "people.json");
    await mkdir(path);
    await writeFile(join(path, "keep"), "x");
    unreadable(await run("name-set", { identityId: SAM, name: "Sam" }), "people.json");
    assert.equal(await readFile(join(path, "keep"), "utf8"), "x");
    assert.ok((await stat(path)).isDirectory());
  });

  test("team.json 解不开：team-get 失败，不另起一个团队 id 盖掉它；名册也不动", async () => {
    const { shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const first = ok(await run("team-get", { identityId: ALEX, seedName: "lab" }))["team"] as { id: string };
    const team = join(shared, "team.json");
    const people = join(shared, "people.json");
    await writeFile(team, `{"v": 1, "id": "${first.id}", "name": `);
    const before = await snapshot(team);
    const roster = await snapshot(people);
    unreadable(await run("team-get", { identityId: ALEX, seedName: "lab" }), "team.json");
    unreadable(await run("team-edit", { identityId: ALEX, edit: { kind: "rename", name: "Lab 2" } }), "team.json");
    assert.deepEqual(await snapshot(team), before);
    assert.deepEqual(await snapshot(people), roster);
  });

  test("team.json 不是这一版认得的记录（例如更新的格式）：同样失败、不动", async () => {
    const { shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const team = join(shared, "team.json");
    await writeFile(team, JSON.stringify({ v: 2, id: "tm-0123456789abcdef", name: { v: "Lab" } }));
    const before = await snapshot(team);
    unreadable(await run("team-get", { identityId: ALEX }), "team.json");
    assert.deepEqual(await snapshot(team), before);
  });

  test("workspaces.json 解不开：登记工作区失败，原件不动", async () => {
    const { rig, shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    await mkdir(join(rig.home, "proj"));
    const path = join(shared, "workspaces.json");
    await writeFile(path, "[[[");
    const before = await snapshot(path);
    unreadable(await run("workspace-add", { dir: join(rig.home, "proj"), name: "proj", identityId: ALEX }), "workspaces.json");
    assert.deepEqual(await snapshot(path), before);
  });

  test("removed.json 解不开：移除一个人整条失败，名册、removed.json、authorized_keys 都不动", async () => {
    const { rig, shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    ok(await run("name-set", { identityId: SAM, name: "Sam" }));
    const removed = join(shared, "removed.json");
    await writeFile(removed, "{");
    await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
    await writeFile(join(rig.home, ".ssh", "authorized_keys"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB sam\n", { mode: 0o600 });
    const people = await snapshot(join(shared, "people.json"));
    const before = await snapshot(removed);
    const keys = await snapshot(join(rig.home, ".ssh", "authorized_keys"));
    unreadable(await run("person-remove", { identityId: ALEX, personId: SAM }), "removed.json");
    assert.deepEqual(await snapshot(join(shared, "people.json")), people);
    assert.deepEqual(await snapshot(removed), before);
    assert.deepEqual(await snapshot(join(rig.home, ".ssh", "authorized_keys")), keys);
  });

  test("invites.json 解不开：发邀请失败；之后任何一次调用的顺手收拾也不把它清空、不删 authorized_keys 里邀请那一行", async () => {
    const { rig, shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const invite = "c".repeat(32);
    const line = `restrict,command="python3 \\"$HOME/.orbita-shared/bin/invite-enrol.py\\" --enrol ${invite}" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC orbita-invite-${invite}\n`;
    await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
    await writeFile(join(rig.home, ".ssh", "authorized_keys"), line, { mode: 0o600 });
    const invites = join(shared, "invites.json");
    await writeFile(invites, '{"invites": [{"v": 1, "id": "' + invite + '"');
    const before = await snapshot(invites);
    const keys = await snapshot(join(rig.home, ".ssh", "authorized_keys"));
    unreadable(await run("invite-create", { identityId: ALEX, key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMD" }), "invites.json");
    ok(await run("dirs", { path: null }));
    assert.deepEqual(await snapshot(invites), before);
    assert.deepEqual(await snapshot(join(rig.home, ".ssh", "authorized_keys")), keys);
  });

  test("owners.json 解不开：列表直说读不出，原件不动", async () => {
    const { shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const path = join(shared, "owners.json");
    await writeFile(path, "{");
    const before = await snapshot(path);
    unreadable(await run("list", { identityId: ALEX }), "owners.json");
    assert.deepEqual(await snapshot(path), before);
  });

  test("对照：文件不在就是空，照常起名、登记", async () => {
    const { rig, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    await mkdir(join(rig.home, "proj"));
    ok(await run("workspace-add", { dir: join(rig.home, "proj"), name: "proj", identityId: ALEX }));
    ok(await run("team-get", { identityId: ALEX, seedName: "lab" }));
  });
});

describe("助手：工作区名单、子会话记录、关联记录读不出时同样不当空", { skip: POSIX_ONLY }, () => {
  const PARENT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const CHILD = "cccccccc-3333-4333-8333-cccccccccccc";
  const LINK = "lk-0123456789abcdef";

  /** 一条 Orbita 在这台上跑着的发起会话：pid 文件指向跑测试的这个进程（活着），主人是 Alex */
  async function liveParent(shared: string, dir: string): Promise<void> {
    await mkdir(join(shared, "agent", PARENT), { recursive: true });
    await writeFile(join(shared, "agent", PARENT, "session.json"), JSON.stringify({ dir }));
    await mkdir(join(shared, "runs", PARENT), { recursive: true });
    await writeFile(join(shared, "runs", PARENT, "0123456789ab.pid"), JSON.stringify({ pid: process.pid, turnId: "0123456789ab" }));
    await writeFile(join(shared, "owners.json"), JSON.stringify({ owners: [{ sessionId: PARENT, id: ALEX, at: 1 }] }));
  }

  test("workspaces.json 解不开、或骨架不对：list 失败（unreadable-file），不回空名单；原件不动", async () => {
    const { shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    const path = join(shared, "workspaces.json");
    for (const damaged of ['{"workspaces": [{"id": "ws-0123456789ab", "dir": "/srv/a"', JSON.stringify({ workspaces: { id: "ws-0123456789ab" } })]) {
      await writeFile(path, damaged);
      const before = await snapshot(path);
      unreadable(await run("list", { identityId: ALEX }), "workspaces.json");
      assert.deepEqual(await snapshot(path), before);
    }
  });

  test("subs.json 解不开：sub-start 失败、什么都不起、原件不动；sub-state 也直说读不出（不回 not-found）", async () => {
    const { rig, shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    await mkdir(join(rig.home, "proj"));
    ok(await run("workspace-add", { dir: join(rig.home, "proj"), name: "proj", identityId: ALEX }));
    await liveParent(shared, join(rig.home, "proj"));
    const path = join(shared, "agent", PARENT, "subs.json");
    await writeFile(path, '{"subs": [{"sessionId": "' + CHILD + '", "agent": "claude-code", "turnId": "0123456789ab"');
    const before = await snapshot(path);
    unreadable(await run("sub-start", { parentId: PARENT, agent: "claude-code", task: "t" }), `agent/${PARENT}/subs.json`);
    unreadable(await run("sub-state", { parentId: PARENT, sessionId: CHILD, turnId: "0123456789ab" }), `agent/${PARENT}/subs.json`);
    assert.deepEqual(await snapshot(path), before);
    assert.deepEqual(await readdir(join(shared, "runs")), [PARENT], "no sub-session turn was started");
    ok(await run("list", { identityId: ALEX }));
  });

  test("subs.json 骨架不对（subs 不是数组）：同样失败、不重建", async () => {
    const { rig, shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    await mkdir(join(rig.home, "proj"));
    ok(await run("workspace-add", { dir: join(rig.home, "proj"), name: "proj", identityId: ALEX }));
    await liveParent(shared, join(rig.home, "proj"));
    const path = join(shared, "agent", PARENT, "subs.json");
    await writeFile(path, JSON.stringify({ subs: { sessionId: CHILD } }));
    const before = await snapshot(path);
    unreadable(await run("sub-start", { parentId: PARENT, agent: "claude-code", task: "t" }), `agent/${PARENT}/subs.json`);
    assert.deepEqual(await snapshot(path), before);
  });

  test("关联的 link.json 解不开：mirror-state 不说 not-found（客户端就不会去重建），mirror-link 不另写一份盖掉它", async () => {
    const { rig, shared, run } = await box();
    ok(await run("name-set", { identityId: ALEX, name: "Alex" }));
    await mkdir(join(rig.home, "proj"));
    const ws = ok(await run("workspace-add", { dir: join(rig.home, "proj"), name: "proj", identityId: ALEX }))["id"] as string;
    ok(await run("mirror-link", { linkId: LINK, cloudWorkspaceId: ws, identityId: ALEX, client: { name: "orbita", version: "0" } }));
    const path = join(shared, "mirrors", LINK, "link.json");
    for (const damaged of ['{"linkId": "' + LINK + '", "ownerId": ', "[]"]) {
      await writeFile(path, damaged);
      const before = await snapshot(path);
      unreadable(await run("mirror-state", { linkId: LINK }), `mirrors/${LINK}/link.json`);
      unreadable(await run("mirror-link", { linkId: LINK, cloudWorkspaceId: ws, identityId: ALEX, client: { name: "orbita", version: "0" } }), `mirrors/${LINK}/link.json`);
      assert.deepEqual(await snapshot(path), before);
    }
  });

  test("对照：关联不在，mirror-state 照旧回 not-found", async () => {
    const { run } = await box();
    const reply = await run("mirror-state", { linkId: LINK });
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, "not-found");
  });
});
