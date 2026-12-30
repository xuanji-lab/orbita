/**
 * 互联电脑上在却读不出的记录：真的助手、真的同步，看界面读的那份快照（RemoteSnapshot）里那台的工作区带不带 recordsUnreadable。
 * 第一次就带、第二次还带、修好后没了；list 因为一份记录读不出整条拒时，那台照样说读不出那份，不说连不上
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteConfig } from "./config.ts";
import { LastSyncStore } from "./last-sync.ts";
import { RemoteService } from "./service.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { helperRequestOf, makeTestRig, nameOnRig, POSIX_ONLY, testPersonId, type TestRig } from "./test-rig.ts";

const ME = { id: testPersonId("a"), name: "Alex" };

const rigs: TestRig[] = [];
const dirs: string[] = [];
after(async () => {
  for (const rig of rigs) await rig.cleanup();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function setup(wrap: (exec: SshExecutor) => SshExecutor = (exec) => exec): Promise<{ rig: TestRig; service: RemoteService }> {
  const rig = await makeTestRig();
  rigs.push(rig);
  const local = await mkdtemp(join(realpathSync(tmpdir()), "orbita-records-shown-"));
  dirs.push(local);
  for (const name of ["proj", "other"]) await mkdir(join(rig.home, name), { recursive: true });
  await nameOnRig(rig, ME.id, ME.name);
  await addRemoteWorkspace(rig.exec, "local", { dir: join(rig.home, "proj"), name: "proj", identityId: ME.id });
  await addRemoteWorkspace(rig.exec, "local", { dir: join(rig.home, "other"), name: "other", identityId: ME.id });
  const config: RemoteConfig = { hosts: [{ id: "cloud-1", name: "box", ssh: "local", claudeConfigDir: null, claudePath: null, me: ME }], links: [] };
  const service = new RemoteService({
    configPath: join(local, "remote.json"),
    exec: wrap(rig.exec),
    loadConfig: async () => config,
    lastSync: new LastSyncStore({ dir: join(local, "last-sync") }),
  });
  return { rig, service };
}

/** 每个工作区说的：带的那几份记录（不带 = null）与连接状态 */
function said(snapshot: RemoteSnapshot | null): { name: string; records: string[] | null; status: string }[] {
  assert.ok(snapshot !== null);
  return snapshot.workspaces.map((workspace) => ({ name: workspace.name, records: workspace.recordsUnreadable ?? null, status: workspace.connection.status }));
}

function everywhere(records: string[] | null): { name: string; records: string[] | null; status: string }[] {
  return ["other", "proj"].map((name) => ({ name, records, status: "online" }));
}

function sorted(rows: { name: string; records: string[] | null; status: string }[]): { name: string; records: string[] | null; status: string }[] {
  return [...rows].sort((a, b) => a.name.localeCompare(b.name));
}

describe("那台上有在却读不出的记录：快照里那台的每个工作区都带着那几份，修好就不带", { skip: POSIX_ONLY }, () => {
  test("agent/ 是个普通文件：第一次同步就带 ~/.orbita-shared/agent/，第二次还带；换回文件夹后不带", async () => {
    const { rig, service } = await setup();
    const agent = join(rig.home, ".orbita-shared", "agent");
    await rm(agent, { recursive: true, force: true });
    await writeFile(agent, "not a folder");
    try {
      for (const round of [1, 2]) assert.deepEqual(sorted(said(await service.sync())), everywhere(["~/.orbita-shared/agent/"]), `round ${String(round)}`);
      await rm(agent);
      await mkdir(agent, { mode: 0o700 });
      assert.deepEqual(sorted(said(await service.sync())), everywhere(null));
    } finally {
      service.stop();
    }
  });

  test("~/.claude/projects 是个普通文件：带 ~/.claude/projects，两次都带；修好后不带", async () => {
    const { rig, service } = await setup();
    const projects = join(rig.home, ".claude", "projects");
    await mkdir(join(rig.home, ".claude"), { recursive: true });
    await rm(projects, { recursive: true, force: true });
    await writeFile(projects, "not a folder");
    try {
      for (const round of [1, 2]) assert.deepEqual(sorted(said(await service.sync())), everywhere(["~/.claude/projects"]), `round ${String(round)}`);
      await rm(projects);
      await mkdir(projects);
      assert.deepEqual(sorted(said(await service.sync())), everywhere(null));
    } finally {
      service.stop();
    }
  });

  test("people.json 坏了、list 整条拒：上一次列到的工作区留着、不标连不上，带 ~/.orbita-shared/people.json，两次都带；修好后不带", async () => {
    const { rig, service } = await setup();
    const people = join(rig.home, ".orbita-shared", "people.json");
    try {
      assert.deepEqual(sorted(said(await service.sync())), everywhere(null));
      const saved = await readFile(people, "utf8");
      await writeFile(people, '{"people": [');
      for (const round of [1, 2]) assert.deepEqual(sorted(said(await service.sync())), everywhere(["~/.orbita-shared/people.json"]), `round ${String(round)}`);
      await writeFile(people, saved);
      assert.deepEqual(sorted(said(await service.sync())), everywhere(null));
    } finally {
      service.stop();
    }
  });

  test("老助手（list 不回 unreadableRecords）：agent/ 坏着也不带，缺席 = 没什么要说的", async () => {
    const strip = (exec: SshExecutor): SshExecutor => async (request) => {
      const result = await exec(request);
      if (helperRequestOf(request)?.cmd !== "list" || result.code !== 0) return result;
      const reply = JSON.parse(result.stdout) as { data?: Record<string, unknown> };
      if (reply.data !== undefined) delete reply.data["unreadableRecords"];
      return { ...result, stdout: `${JSON.stringify(reply)}\n` };
    };
    const { rig, service } = await setup(strip);
    const agent = join(rig.home, ".orbita-shared", "agent");
    await rm(agent, { recursive: true, force: true });
    await writeFile(agent, "not a folder");
    try {
      const snapshot = await service.sync();
      assert.deepEqual(sorted(said(snapshot)), everywhere(null));
      assert.equal(snapshot?.workspaces.some((workspace) => "recordsUnreadable" in workspace), false);
    } finally {
      service.stop();
    }
  });
});
