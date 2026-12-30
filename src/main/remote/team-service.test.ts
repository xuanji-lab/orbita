/**
 * 团队这一层，端到端：几台「电脑」是 test-rig 的临时家目录（真的助手、真的 people.json / team.json / authorized_keys），
 * 几台「设备」各有自己的 remote.json 与公钥。执行器按设备的公钥在不在那台的 authorized_keys 里决定让不让进——
 * 移除一个人之后他的设备真的进不去。连不上的电脑回 ssh 的超时。
 */
import { after, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fsp, { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeInviteCode } from "../../shared/invite-code.ts";
import { removalProgress, teamMemberRows, teamPowers, type CloudTeam, type CloudTeams, type TeamResult } from "../../shared/remote-team.ts";
import { loadRemoteConfig, RemoteConfigDamaged, saveRemoteConfig, type RemoteHostConfig } from "./config.ts";
import { CloudSetupService } from "./setup-service.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { createInterconnectSwitch, gateExecutor, INTERCONNECT_OFF_DETAIL, type InterconnectSwitchControl } from "./interconnect-switch.ts";
import { TeamService } from "./team-service.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import { helperRequestOf, makeTestRig, POSIX_ONLY, type TestRig } from "./test-rig.ts";

const rigs: TestRig[] = [];
after(async () => {
  for (const rig of rigs) await rig.cleanup();
});

function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function ed25519(seed: number): string {
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(Buffer.alloc(32, seed))]).toString("base64")}`;
}

interface Computer {
  rig: TestRig;
  ssh: string;
  offline: boolean;
}

async function computer(ssh: string, keys: string[] = []): Promise<Computer> {
  const rig = await makeTestRig();
  rigs.push(rig);
  await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(rig.home, ".ssh", "authorized_keys"), keys.map((key) => `${key}\n`).join(""), { mode: 0o600 });
  return { rig, ssh, offline: false };
}

async function authorized(at: Computer): Promise<string> {
  return readFile(join(at.rig.home, ".ssh", "authorized_keys"), "utf8").catch(() => "");
}

/** 公钥不在那台的 authorized_keys 里就不让进，同 sshd */
function executor(computers: Computer[], key: string): SshExecutor {
  return async (request) => {
    const at = computers.find((each) => each.ssh === request.target);
    if (at === undefined || at.offline) return { code: 255, stdout: "", stderr: `ssh: connect to host ${request.target} port 22: Connection timed out`, timedOut: false, spawnError: null };
    if (!(await authorized(at)).includes(key.split(" ")[1] ?? "?")) return { code: 255, stdout: "", stderr: "Permission denied (publickey).", timedOut: false, spawnError: null };
    return at.rig.exec(request);
  };
}

interface Device {
  service: TeamService;
  configPath: string;
  key: string;
  removedHosts: string[];
}

async function device(computers: Computer[], key: string, hosts: RemoteHostConfig[] = [], extra: Partial<ConstructorParameters<typeof TeamService>[0]> = {}): Promise<Device> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-team-device-"));
  const configPath = join(dir, "remote.json");
  await saveRemoteConfig(configPath, { hosts, links: [] });
  const removedHosts: string[] = [];
  const service = new TeamService({
    configPath,
    exec: executor(computers, key),
    storePath: join(dir, "remote-teams.json"),
    localKeys: async () => [key],
    removeHost: async (id) => {
      removedHosts.push(id);
      const config = await loadRemoteConfig(configPath);
      if (config !== null) await saveRemoteConfig(configPath, { hosts: config.hosts.filter((host) => host.id !== id), links: [] });
    },
    ...extra,
  });
  return { service, configPath, key, removedHosts };
}

function only(teams: CloudTeams): CloudTeam {
  assert.equal(teams.teams.length, 1, JSON.stringify(teams.teams.map((t) => t.name)));
  const team = teams.teams[0];
  assert.ok(team !== undefined);
  return team;
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

const ALEX_KEY = ed25519(1);
const SAM_KEY = ed25519(2);
const JO_KEY = ed25519(3);
const STRANGER_KEY = ed25519(9);

/** Alex 建团队、加两台（gpubox、labbox）。新账号里只有 Alex 这台设备的钥（brief 38 那一步放进去的） */
async function alexTeam(): Promise<{ gpu: Computer; lab: Computer; alex: Device; teamId: string; computers: Computer[] }> {
  const gpu = await computer("orbita-t1@gpubox", [ALEX_KEY, STRANGER_KEY]);
  const lab = await computer("orbita-t1@labbox", [ALEX_KEY]);
  const computers = [gpu, lab];
  const alex = await device(computers, ALEX_KEY);
  const created = ok(await alex.service.create("Lab team", "Alex"));
  ok(await alex.service.addComputer(created.teamId, { name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }));
  ok(await alex.service.addComputer(created.teamId, { name: "labbox", ssh: lab.ssh, claudeConfigDir: null }));
  return { gpu, lab, alex, teamId: created.teamId, computers };
}

/** 被邀请方的设备：第一台已用码登记过（这里直接把公钥放进去，同 enrol），别的电脑的登记走 redeemTeamInvite */
async function invitee(computers: Computer[], key: string, first: Computer): Promise<Device> {
  await writeFile(join(first.rig.home, ".ssh", "authorized_keys"), `${await authorized(first)}${key}\n`);
  return device(computers, key, [], {
    redeemTeamInvite: async (ssh) => {
      const at = computers.find((each) => each.ssh === ssh);
      if (at === undefined || at.offline) return { ok: false, failure: "offline", detail: "timeout" };
      await writeFile(join(at.rig.home, ".ssh", "authorized_keys"), `${await authorized(at)}${key}\n`);
      return { ok: true, added: true };
    },
  });
}

describe("团队：建、加电脑、一份码邀请", { skip: POSIX_ONLY }, () => {
  test("建团队、加两台：我在两台上是同一个 id、管理员；两台的名册一样", async () => {
    const { alex, teamId, gpu, lab } = await alexTeam();
    const team = only(await alex.service.list());
    assert.equal(team.id, teamId);
    assert.deepEqual(team.computers.map((c) => [c.name, c.contact.state]), [
      ["gpubox", "online"],
      ["labbox", "online"],
    ]);
    deepRoles(team, [["Alex", "manager"]]);
    const hosts = (await loadRemoteConfig(alex.configPath))?.hosts ?? [];
    assert.equal(new Set(hosts.map((host) => host.me?.id)).size, 1);
    assert.equal(hosts[0]?.me?.id, team.me);
    for (const at of [gpu, lab]) assert.equal((await authorized(at)).includes(STRANGER_KEY) || at === lab, true);
  });

  test("邀请码给整个团队（第 2 版，带团队 id）；Sam 贴一次、起一次名，两台都能用、同一个 id", async () => {
    const { alex, teamId, gpu, lab, computers } = await alexTeam();
    const invite = ok(await alex.service.inviteCreate(teamId));
    assert.equal(decodeInviteCode(invite.code)?.team, teamId.slice(3, 13));
    assert.deepEqual(invite.missed, []);
    assert.equal(invite.invite.computers.length, 2);

    const sam = await invitee(computers, SAM_KEY, gpu);
    const joined = ok(await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam"));
    assert.deepEqual(joined.computers.map((c) => c.outcome), ["joined", "joined"]);
    const team = only(joined.teams);
    assert.equal(team.id, teamId);
    assert.deepEqual(team.computers.map((c) => c.contact.state), ["online", "online"]);
    const hosts = (await loadRemoteConfig(sam.configPath))?.hosts ?? [];
    assert.deepEqual(hosts.map((host) => host.ssh), [gpu.ssh, lab.ssh]);
    assert.equal(new Set(hosts.map((host) => host.me?.id)).size, 1);
    assert.equal(teamPowers(team).mayManage, false);
    assert.equal((await authorized(lab)).includes(SAM_KEY), true);
  });

  test("加入时 labbox 连不上：那台是 waiting；之后 Alex 的 Orbita 连上 labbox 把名册带过去，Sam 不用再要码就能用", async () => {
    const { alex, teamId, gpu, lab, computers } = await alexTeam();
    ok(await alex.service.inviteCreate(teamId));
    lab.offline = true;
    const sam = await invitee(computers, SAM_KEY, gpu);
    const joined = ok(await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam"));
    assert.deepEqual(joined.computers.map((c) => c.outcome), ["joined", "waiting"]);
    lab.offline = false;
    assert.equal((await authorized(lab)).includes(SAM_KEY), false);
    ok(await alex.service.sync());
    assert.equal((await authorized(lab)).includes(SAM_KEY), true);
    const team = only(ok(await sam.service.sync()).teams);
    assert.deepEqual(team.computers.map((c) => c.contact.state), ["online", "online"]);
  });

  test("之后加进团队的电脑：已有成员什么都不做，下一次同步就能用", async () => {
    const { alex, teamId, gpu, computers } = await alexTeam();
    ok(await alex.service.inviteCreate(teamId));
    const sam = await invitee(computers, SAM_KEY, gpu);
    ok(await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam"));
    const third = await computer("orbita-t1@thirdbox", [ALEX_KEY]);
    computers.push(third);
    ok(await alex.service.addComputer(teamId, { name: "thirdbox", ssh: third.ssh, claudeConfigDir: null }));
    assert.equal((await authorized(third)).includes(SAM_KEY), true);
    const team = only(ok(await sam.service.sync()).teams);
    assert.deepEqual(team.computers.map((c) => [c.name, c.contact.state]), [
      ["gpubox", "online"],
      ["labbox", "online"],
      ["thirdbox", "online"],
    ]);
  });
});

function deepRoles(team: CloudTeam, expected: [string, string][]): void {
  assert.deepEqual(team.members.map((m) => [m.name, m.role]), expected);
}

async function withSam(): Promise<{ alex: Device; sam: Device; teamId: string; gpu: Computer; lab: Computer; computers: Computer[]; samId: string }> {
  const base = await alexTeam();
  ok(await base.alex.service.inviteCreate(base.teamId));
  const sam = await invitee(base.computers, SAM_KEY, base.gpu);
  const joined = ok(await sam.service.join({ name: "gpubox", ssh: base.gpu.ssh, claudeConfigDir: null }, "Sam"));
  ok(await base.alex.service.sync());
  const samId = only(joined.teams).me;
  assert.ok(samId !== null);
  return { ...base, sam, samId };
}

describe("团队：角色与移除", { skip: POSIX_ONLY }, () => {
  test("改角色存在团队上，每台一样", async () => {
    const { alex, sam, teamId, samId } = await withSam();
    ok(await alex.service.setRole(teamId, samId, "inviter"));
    const team = only(ok(await sam.service.sync()).teams);
    deepRoles(team, [
      ["Alex", "manager"],
      ["Sam", "inviter"],
    ]);
    assert.equal(teamPowers(team).mayInvite, true);
    assert.deepEqual(teamMemberRows(only(await alex.service.list())).find((row) => row.isMe)?.roles, []);
  });

  test("移除时 labbox 连不上：gpubox 当场删、labbox 记着没删完；Alex 的 Orbita 下次连上 labbox 删完、标记清掉；Sam 的设备再也进不去", async () => {
    const { alex, sam, teamId, gpu, lab, samId } = await withSam();
    lab.offline = true;
    const removed = ok(await alex.service.removeMember(teamId, samId));
    assert.equal(removed.pending.length, 1);
    assert.equal(removed.done.length, 1);
    assert.deepEqual(removed.noKey, []);
    assert.equal((await authorized(gpu)).includes(SAM_KEY), false);
    assert.equal((await authorized(lab)).includes(SAM_KEY), true);
    const progress = removalProgress(only(removed.teams), samId);
    assert.deepEqual(progress.pending.map((c) => c.name), ["labbox"]);

    lab.offline = false;
    const after = only(ok(await alex.service.sync()).teams);
    assert.equal((await authorized(lab)).includes(SAM_KEY), false);
    assert.equal(removalProgress(after, samId).finished, true);

    const samView = only(ok(await sam.service.sync()).teams);
    assert.deepEqual(samView.computers.map((c) => c.contact.state), ["offline", "offline"]);
  });

  test("移除时 gpubox 上已经没有他的钥匙：结果里说这台什么都没删，labbox 照常删掉、不算没删完", async () => {
    const { alex, teamId, gpu, lab, samId } = await withSam();
    const path = join(gpu.rig.home, ".ssh", "authorized_keys");
    const lines = (await readFile(path, "utf8")).split("\n");
    await writeFile(path, lines.filter((line) => !line.includes(SAM_KEY.split(" ")[1] ?? "?")).join("\n"));
    const removed = ok(await alex.service.removeMember(teamId, samId));
    const team = only(removed.teams);
    const nameOf = (id: string): string | undefined => team.computers.find((computer) => computer.id === id)?.name;
    assert.deepEqual(removed.noKey.map(nameOf), ["gpubox"]);
    assert.deepEqual(removed.pending, []);
    assert.equal(removed.done.length, 2);
    assert.equal((await authorized(lab)).includes(SAM_KEY), false);
    assert.equal(removalProgress(team, samId).finished, true);
  });

  test("被移除的人的钥匙还连得上（和留下的人共用一把）：他的设备下次连上就不再显示这个团队", async () => {
    const base = await alexTeam();
    ok(await base.alex.service.inviteCreate(base.teamId));
    const jo = await invitee(base.computers, ALEX_KEY, base.gpu);
    const joined = ok(await jo.service.join({ name: "gpubox", ssh: base.gpu.ssh, claudeConfigDir: null }, "Jo"));
    const joId = only(joined.teams).me;
    assert.ok(joId !== null);
    const removed = ok(await base.alex.service.removeMember(base.teamId, joId));
    assert.deepEqual(removed.noKey, []);
    assert.deepEqual(removed.pending, []);
    assert.equal((await authorized(base.gpu)).includes(ALEX_KEY), true);
    const after = ok(await jo.service.sync());
    assert.deepEqual(after.teams.teams, []);
    assert.deepEqual((await loadRemoteConfig(jo.configPath))?.hosts, []);
  });

  test("两台设备同时在两台电脑上改（Alex 在 gpubox 上改 Sam 的角色，Sam 升了管理员，在 labbox 上改团队名，两台此时互不相通）：都在", async () => {
    const { alex, sam, teamId, samId, gpu, lab } = await withSam();
    ok(await alex.service.setRole(teamId, samId, "manager"));
    ok(await sam.service.sync());
    lab.offline = true;
    ok(await alex.service.setRole(teamId, samId, "inviter"));
    lab.offline = false;
    gpu.offline = true;
    ok(await sam.service.rename(teamId, "Lab two"));
    gpu.offline = false;
    ok(await alex.service.sync());
    ok(await sam.service.sync());
    for (const each of [only(await alex.service.list()), only(await sam.service.list())]) {
      assert.equal(each.name, "Lab two");
      assert.equal(each.members.find((m) => m.id === samId)?.role, "inviter");
    }
  });
});

describe("团队：一个账号一个团队、去掉一台电脑", { skip: POSIX_ONLY }, () => {
  test("加的账号装着另一个团队：拒 other-team，本机什么都没写", async () => {
    const { alex, teamId, computers } = await alexTeam();
    const other = await computer("orbita-t2@labbox", [ALEX_KEY]);
    computers.push(other);
    const otherDevice = await device([other], ALEX_KEY);
    const second = ok(await otherDevice.service.create("Other team", "Alex"));
    ok(await otherDevice.service.addComputer(second.teamId, { name: "labbox", ssh: other.ssh, claudeConfigDir: null }));
    const svc = new TeamService({ configPath: alex.configPath, exec: executor([other], ALEX_KEY), localKeys: async () => [ALEX_KEY] });
    const check = ok(await svc.accountCheck(teamId, { name: "x", ssh: other.ssh, claudeConfigDir: null }));
    assert.equal(check.fit, "other-team");
    const before = await loadRemoteConfig(alex.configPath);
    const refused = await alex.service.addComputer(teamId, { name: "labbox-2", ssh: other.ssh, claudeConfigDir: null });
    assert.equal(refused.ok ? null : refused.failure, "other-team");
    assert.deepEqual(await loadRemoteConfig(alex.configPath), before);
  });

  test("去掉 labbox：全队都不再用它（Sam 的设备下次同步也去掉），labbox 上的东西不动", async () => {
    const { alex, sam, teamId, lab } = await withSam();
    const team = only(await alex.service.list());
    const labId = team.computers.find((c) => c.name === "labbox")?.id ?? "";
    const people = await readFile(join(lab.rig.home, ".orbita-shared", "people.json"), "utf8");
    ok(await alex.service.removeComputer(teamId, labId));
    assert.deepEqual(only(await alex.service.list()).computers.map((c) => c.name), ["gpubox"]);
    const samTeam = only(ok(await sam.service.sync()).teams);
    assert.deepEqual(samTeam.computers.map((c) => c.name), ["gpubox"]);
    assert.deepEqual(((await loadRemoteConfig(sam.configPath))?.hosts ?? []).map((h) => h.name), ["gpubox"]);
    assert.equal(await readFile(join(lab.rig.home, ".orbita-shared", "people.json"), "utf8"), people);
  });
});

describe("团队：迁移（升级前的互联电脑）", { skip: POSIX_ONLY }, () => {
  test("两台设备先后升级：同一台电脑得到同一个团队 id，成员与角色都在，谁也不用重新加入；还没连上时是 provisional", async () => {
    const box = await computer("dev@gpubox", [ALEX_KEY, JO_KEY]);
    await mkdir(join(box.rig.home, ".orbita-shared"), { recursive: true });
    const people = [
      { id: "a".repeat(32), name: "Alex", manager: true, createdAt: 1, keys: [ALEX_KEY] },
      { id: "d".repeat(32), name: "Jo", createdAt: 2, keys: [JO_KEY] },
    ];
    await writeFile(join(box.rig.home, ".orbita-shared", "people.json"), JSON.stringify({ people }));
    const host = (id: string, me: string, name: string): RemoteHostConfig => ({ id, name: "gpubox", ssh: box.ssh, claudeConfigDir: null, claudePath: null, me: { id: me, name } });
    const jo = await device([box], JO_KEY, [host("cloud-jo", "d".repeat(32), "Jo")]);
    const alex = await device([box], ALEX_KEY, [host("cloud-alex", "a".repeat(32), "Alex")]);
    const before = only(await jo.service.list());
    assert.equal(before.provisional, true);
    assert.equal(before.name, "gpubox");
    const joTeam = only(ok(await jo.service.sync()).teams);
    const alexTeam = only(ok(await alex.service.sync()).teams);
    assert.equal(joTeam.provisional, undefined);
    assert.equal(joTeam.id, alexTeam.id);
    assert.equal(joTeam.name, "gpubox");
    deepRoles(alexTeam, [
      ["Alex", "manager"],
      ["Jo", "member"],
    ]);
    assert.equal(alexTeam.me, "a".repeat(32));
    assert.equal(joTeam.computers[0]?.localId, "cloud-jo");
  });
});

async function teamFile(at: Computer): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(at.rig.home, ".orbita-shared", "team.json"), "utf8")) as Record<string, unknown>;
}

function counting(exec: SshExecutor, cmd: string): { exec: SshExecutor; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    exec: async (request) => {
      if (typeof request.stdin === "string" && request.stdin.startsWith(`{"cmd":"${cmd}"`)) calls.push(request.target);
      return exec(request);
    },
  };
}

describe("团队：同步与改动的细节", { skip: POSIX_ONLY }, () => {
  test("一次同步里，第二台带来的改动也交回第一台（第二轮）", async () => {
    const { alex, sam, teamId, samId, gpu } = await withSam();
    ok(await alex.service.setRole(teamId, samId, "manager"));
    ok(await sam.service.sync());
    gpu.offline = true;
    ok(await sam.service.rename(teamId, "Lab two"));
    gpu.offline = false;
    assert.notEqual((await teamFile(gpu))["name"], undefined);
    assert.equal(((await teamFile(gpu))["name"] as { v: string }).v, "Lab team");
    ok(await alex.service.sync());
    assert.equal(((await teamFile(gpu))["name"] as { v: string }).v, "Lab two");
  });

  test("手里的团队记录不再列我（也没有移除我的那条）：本机丢掉这个团队与它的电脑", async () => {
    const { sam, samId, computers } = await withSam();
    const storePath = join(sam.configPath, "..", "remote-teams.json");
    const file = JSON.parse(await readFile(storePath, "utf8")) as { teams: { record: { members: { id: string }[] } }[] };
    for (const each of file.teams) each.record.members = each.record.members.filter((member) => member.id !== samId);
    await writeFile(storePath, JSON.stringify(file));
    for (const each of computers) each.offline = true;
    const after = ok(await sam.service.sync());
    assert.deepEqual(after.teams.teams, []);
    assert.equal(sam.removedHosts.length, 2);
  });

  test("团队只剩一台：不能把它去掉", async () => {
    const gpu = await computer("orbita-t1@gpubox", [ALEX_KEY]);
    const alex = await device([gpu], ALEX_KEY);
    const created = ok(await alex.service.create("Solo", "Alex"));
    const added = ok(await alex.service.addComputer(created.teamId, { name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }));
    const refused = await alex.service.removeComputer(created.teamId, added.computerId);
    assert.equal(refused.ok ? null : refused.failure, "invalid");
    assert.deepEqual(only(await alex.service.list()).computers.map((c) => c.name), ["gpubox"]);
  });

  test("去掉排在第一的那台：在别的电脑上去掉，不在它自己身上试", async () => {
    const { alex, teamId, gpu, lab } = await alexTeam();
    const gpuId = only(await alex.service.list()).computers.find((c) => c.name === "gpubox")?.id ?? "";
    ok(await alex.service.removeComputer(teamId, gpuId));
    assert.deepEqual(only(await alex.service.list()).computers.map((c) => c.name), ["labbox"]);
    assert.deepEqual(((await teamFile(lab))["computers"] as { id: string }[]).map((c) => c.id).includes(gpuId), false);
    assert.equal(((await teamFile(gpu))["computers"] as { id: string }[]).some((c) => c.id === gpuId), true);
  });

  test("本机已有这个地址：加电脑拒 duplicate，什么都不写", async () => {
    const { alex, teamId, gpu } = await alexTeam();
    const before = await loadRemoteConfig(alex.configPath);
    const refused = await alex.service.addComputer(teamId, { name: "again", ssh: gpu.ssh, claudeConfigDir: null });
    assert.equal(refused.ok ? null : refused.failure, "duplicate");
    assert.deepEqual(await loadRemoteConfig(alex.configPath), before);
  });

  test("加入走完（成了、没成）都删掉团队邀请的临时钥匙", async () => {
    const { alex, teamId, gpu, computers } = await alexTeam();
    ok(await alex.service.inviteCreate(teamId));
    let drops = 0;
    await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), `${await authorized(gpu)}${SAM_KEY}\n`);
    const sam = await device(computers, SAM_KEY, [], { dropTeamInvite: async () => void (drops += 1) });
    ok(await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam"));
    assert.equal(drops, 1);
    const again = await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam");
    assert.equal(again.ok ? null : again.failure, "duplicate");
    assert.equal(drops, 2);
  });

  test("迁移只问还没归到团队的电脑：第二次同步不再 team-get", async () => {
    const box = await computer("dev@gpubox", [ALEX_KEY]);
    await mkdir(join(box.rig.home, ".orbita-shared"), { recursive: true });
    await writeFile(join(box.rig.home, ".orbita-shared", "people.json"), JSON.stringify({ people: [{ id: "a".repeat(32), name: "Alex", manager: true, createdAt: 1, keys: [ALEX_KEY] }] }));
    const counter = counting(executor([box], ALEX_KEY), "team-get");
    const host: RemoteHostConfig = { id: "cloud-alex", name: "gpubox", ssh: box.ssh, claudeConfigDir: null, claudePath: null, me: { id: "a".repeat(32), name: "Alex" } };
    const alex = await device([box], ALEX_KEY, [host], { exec: counter.exec });
    ok(await alex.service.sync());
    ok(await alex.service.sync());
    assert.deepEqual(counter.calls, [box.ssh]);
  });

  test("第一台拒了（不再是管理员）：不拿到另一台还当我是管理员的旧记录上再试", async () => {
    const { alex, sam, teamId, samId, lab } = await withSam();
    ok(await alex.service.setRole(teamId, samId, "manager"));
    ok(await sam.service.sync());
    lab.offline = true;
    ok(await alex.service.setRole(teamId, samId, "member"));
    lab.offline = false;
    const alexId = only(await alex.service.list()).me ?? "";
    const refused = await sam.service.setRole(teamId, alexId, "member");
    assert.equal(refused.ok ? null : refused.failure, "not-manager");
    const labRecord = await teamFile(lab);
    assert.equal((labRecord["members"] as { id: string; role: { v: string } }[]).find((m) => m.id === alexId)?.role.v, "manager");
  });

  test("撤回邀请时有一台连不上：那台的邀请还记着，下次再撤", async () => {
    const { alex, teamId, lab } = await alexTeam();
    const created = ok(await alex.service.inviteCreate(teamId));
    const labId = only(await alex.service.list()).computers.find((c) => c.name === "labbox")?.id ?? "";
    lab.offline = true;
    const withdrawn = ok(await alex.service.inviteWithdraw(teamId, created.invite.id));
    assert.deepEqual(withdrawn.invites.map((each) => [each.id, each.computers]), [[created.invite.id, [labId]]]);
  });
});

describe("同步 / 加入到一半关了互联：之后什么都不写", { skip: POSIX_ONLY }, () => {
  /** 这条命令的回话先扣着：放行之前测试把互联关掉 */
  function holding(exec: SshExecutor, cmd: string): { exec: SshExecutor; arrived: Promise<void>; release: () => void } {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrive = (): void => undefined;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    let held = false;
    return {
      exec: async (request) => {
        const result = await exec(request);
        if (!held && request.stdin?.startsWith(`{"cmd":"${cmd}"`) === true) {
          held = true;
          arrive();
          await gate;
        }
        return result;
      },
      arrived,
      release,
    };
  }

  test("加入：team-get 回来之前关了，团队里别的电脑不再加进 remote.json（亲手加的那一台照记）", async () => {
    const { alex, teamId, gpu, computers } = await alexTeam();
    ok(await alex.service.inviteCreate(teamId));
    await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), `${await authorized(gpu)}${SAM_KEY}\n`);
    const interconnect = createInterconnectSwitch(true);
    const held = holding(executor(computers, SAM_KEY), "team-get");
    const sam = await device(computers, SAM_KEY, [], { exec: held.exec, interconnect });
    const joining = sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam");
    await held.arrived;
    interconnect.set(false);
    held.release();
    await joining;
    assert.deepEqual(((await loadRemoteConfig(sam.configPath))?.hosts ?? []).map((host) => host.ssh), [gpu.ssh]);
  });

  test("迁移：team-get 回来之前关了，不把那份团队记进本机", async () => {
    const { alex, computers } = await alexTeam();
    const hosts = (await loadRemoteConfig(alex.configPath))?.hosts ?? [];
    const interconnect = createInterconnectSwitch(true);
    const held = holding(executor(computers, ALEX_KEY), "team-get");
    const fresh = await device(computers, ALEX_KEY, hosts, { exec: held.exec, interconnect });
    const syncing = fresh.service.sync();
    await held.arrived;
    interconnect.set(false);
    held.release();
    await syncing;
    await assert.rejects(readFile(join(fresh.configPath, "..", "remote-teams.json")), "团队账一笔都没写");
    assert.deepEqual(((await loadRemoteConfig(fresh.configPath))?.hosts ?? []).map((host) => host.id), hosts.map((host) => host.id));
  });

  test("补电脑：开着进来、读 remote.json 的那一会儿关了，团队里有、本机没有的那台不加，remote.json 与团队账都不动", async () => {
    const { alex, lab, computers } = await alexTeam();
    const configPath = alex.configPath;
    const storePath = join(dirname(configPath), "remote-teams.json");
    const all = (await loadRemoteConfig(configPath))?.hosts ?? [];
    await saveRemoteConfig(configPath, { hosts: all.filter((host) => host.ssh !== lab.ssh), links: [] });
    const configBefore = await readFile(configPath, "utf8");
    const storeBefore = await readFile(storePath, "utf8");
    const interconnect = createInterconnectSwitch(true);
    let sidebarSyncs = 0;
    const service = new TeamService({ configPath, exec: executor(computers, ALEX_KEY), storePath, localKeys: async () => [ALEX_KEY], interconnect, requestSidebarSync: () => (sidebarSyncs += 1) });
    // 扣住的是 addMissingHosts 里 this.config() 那一次读：读完、交回之前把互联关掉，之后才进改 remote.json 的那一步
    const realReadFile = fsp.readFile;
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrive = (): void => undefined;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    let held = false;
    mock.method(fsp, "readFile", async (...args: Parameters<typeof realReadFile>) => {
      const hold = !held && args[0] === configPath && (new Error().stack ?? "").includes("addMissingHosts");
      if (hold) held = true;
      const bytes = await realReadFile(...args);
      if (hold) {
        arrive();
        await gate;
      }
      return bytes;
    });
    syncBuiltinESMExports();
    try {
      const syncing = service.sync();
      await arrived;
      interconnect.set(false);
      release();
      await syncing;
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(held, true, "扣住了 addMissingHosts 读 remote.json 的那一次");
    assert.equal(await readFile(configPath, "utf8"), configBefore, "remote.json 一笔都没写（labbox 没加进来）");
    assert.equal(await readFile(storePath, "utf8"), storeBefore, "团队账一笔都没写");
    assert.equal(sidebarSyncs, 0);
  });

  for (const offAt of [1, 2]) {
    test(`被移出团队、删本机电脑删到第 ${offAt} 台时关了：后面的不删、团队账不清；开回来再同步才删完`, async () => {
      const { sam, samId, computers } = await withSam();
      const storePath = join(sam.configPath, "..", "remote-teams.json");
      const file = JSON.parse(await readFile(storePath, "utf8")) as { teams: { record: { members: { id: string }[] } }[] };
      for (const each of file.teams) each.record.members = each.record.members.filter((member) => member.id !== samId);
      await writeFile(storePath, JSON.stringify(file));
      for (const each of computers) each.offline = true;
      const interconnect = createInterconnectSwitch(true);
      const removed: string[] = [];
      const service = new TeamService({
        configPath: sam.configPath,
        exec: executor(computers, SAM_KEY),
        storePath,
        localKeys: async () => [SAM_KEY],
        interconnect,
        removeHost: async (id) => {
          removed.push(id);
          const config = await loadRemoteConfig(sam.configPath);
          if (config !== null) await saveRemoteConfig(sam.configPath, { hosts: config.hosts.filter((host) => host.id !== id), links: [] });
          if (removed.length === offAt) interconnect.set(false);
        },
      });
      const storeBefore = await readFile(storePath, "utf8");
      await service.sync();
      assert.equal(removed.length, offAt, "关了之后不再删");
      assert.equal(((await loadRemoteConfig(sam.configPath))?.hosts ?? []).length, 2 - offAt);
      assert.equal(await readFile(storePath, "utf8"), storeBefore, "团队账没清");
      interconnect.set(true);
      const again = ok(await service.sync());
      assert.deepEqual(again.teams.teams, []);
      assert.equal(new Set(removed).size, 2);
      assert.deepEqual((await loadRemoteConfig(sam.configPath))?.hosts, []);
    });
  }

  test("补电脑：remote.json 已经加上、团队账还没记的那一下关了：团队账不写；开回来同步，那台归回团队、不重复加", async () => {
    const { alex, lab, computers } = await alexTeam();
    const configPath = alex.configPath;
    const storePath = join(dirname(configPath), "remote-teams.json");
    const all = (await loadRemoteConfig(configPath))?.hosts ?? [];
    await saveRemoteConfig(configPath, { hosts: all.filter((host) => host.ssh !== lab.ssh), links: [] });
    const storeBefore = await readFile(storePath, "utf8");
    const interconnect = createInterconnectSwitch(true);
    const service = new TeamService({ configPath, exec: executor(computers, ALEX_KEY), storePath, localKeys: async () => [ALEX_KEY], interconnect, requestSidebarSync: () => interconnect.set(false) });
    await service.sync();
    const added = ((await loadRemoteConfig(configPath))?.hosts ?? []).find((host) => host.ssh === lab.ssh);
    assert.ok(added !== undefined, "remote.json 那一笔在关之前已经落了");
    assert.equal(await readFile(storePath, "utf8"), storeBefore, "团队账一笔都没写");
    interconnect.set(true);
    const team = only(ok(await service.sync()).teams);
    assert.equal(team.computers.find((computer) => computer.name === "labbox")?.localId, added.id);
    assert.deepEqual(((await loadRemoteConfig(configPath))?.hosts ?? []).filter((host) => host.ssh === lab.ssh).map((host) => host.id), [added.id]);
  });

  test("加入：登记别的电脑登记到一半关了，后面那台不再信任它的主机钥、不再登记", async () => {
    const { alex, teamId, gpu, computers } = await alexTeam();
    const extra = await computer("orbita-t1@thirdbox", [ALEX_KEY]);
    computers.push(extra);
    ok(await alex.service.addComputer(teamId, { name: "thirdbox", ssh: extra.ssh, claudeConfigDir: null }));
    ok(await alex.service.inviteCreate(teamId));
    await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), `${await authorized(gpu)}${SAM_KEY}\n`);
    const interconnect = createInterconnectSwitch(true);
    const trusted: string[] = [];
    const redeemed: string[] = [];
    const sam = await device(computers, SAM_KEY, [], {
      interconnect,
      trustHost: async (ssh) => void trusted.push(ssh),
      redeemTeamInvite: async (ssh) => {
        redeemed.push(ssh);
        interconnect.set(false);
        return { ok: true, added: true };
      },
    });
    await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam");
    assert.equal(trusted.length, 1, JSON.stringify(trusted));
    assert.equal(redeemed.length, 1);
    interconnect.set(true);
    ok(await sam.service.sync());
    assert.ok(trusted.includes(extra.ssh), "开回来同步时照常信任后面那台的主机钥");
  });

  test("加入：一开始就关着——什么都不连、不写、不信任；开回来再加入照常", async () => {
    const { alex, teamId, gpu, lab, computers } = await alexTeam();
    ok(await alex.service.inviteCreate(teamId));
    await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), `${await authorized(gpu)}${SAM_KEY}\n`);
    const interconnect = createInterconnectSwitch(false);
    const trusted: string[] = [];
    const sam = await device(computers, SAM_KEY, [], {
      exec: gateExecutor(interconnect, executor(computers, SAM_KEY)),
      interconnect,
      trustHost: async (ssh) => void trusted.push(ssh),
      redeemTeamInvite: async () => ({ ok: true, added: true }),
    });
    const refused = await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam");
    assert.equal(refused.ok, false);
    assert.deepEqual((await loadRemoteConfig(sam.configPath))?.hosts, []);
    await assert.rejects(readFile(join(sam.configPath, "..", "remote-teams.json")), "团队账一笔都没写");
    assert.equal(trusted.length, 0);
    interconnect.set(true);
    ok(await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam"));
    assert.deepEqual(((await loadRemoteConfig(sam.configPath))?.hosts ?? []).map((host) => host.ssh).sort(), [gpu.ssh, lab.ssh].sort());
    assert.ok(trusted.includes(lab.ssh));
  });
});

describe("本机 remote.json 读不出来：加入团队、往团队里加电脑都在发给那台电脑之前就拒，谁都不写", { skip: POSIX_ONLY }, () => {
  test("加入：拒 config-damaged，一次 ssh 都没有，原件一个字节不动；移走它（没有记着的东西 = 空配置）之后同一份邀请照新装加入", async () => {
    const { alex, teamId, gpu, computers } = await alexTeam();
    ok(await alex.service.inviteCreate(teamId));
    await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), `${await authorized(gpu)}${SAM_KEY}\n`);
    const sent: string[] = [];
    const samExec = executor(computers, SAM_KEY);
    const sam = await device(computers, SAM_KEY, [], {
      exec: (request) => {
        sent.push(request.target);
        return samExec(request);
      },
      redeemTeamInvite: async (ssh) => {
        const at = computers.find((each) => each.ssh === ssh);
        if (at === undefined) return { ok: false, failure: "offline", detail: "timeout" };
        await writeFile(join(at.rig.home, ".ssh", "authorized_keys"), `${await authorized(at)}${SAM_KEY}\n`);
        return { ok: true, added: true };
      },
    });
    const spoiled = '{"hosts": [{"id": "h-gpubox", 写坏';
    await writeFile(sam.configPath, spoiled);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const refused = await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam");
      assert.equal(refused.ok, false);
      assert.equal(refused.ok ? null : refused.failure, "config-damaged");
      assert.deepEqual(sent, [], "什么都没发给那台电脑");
      assert.equal(await readFile(sam.configPath, "utf8"), spoiled);
      await fsp.rm(sam.configPath);
      const joined = ok(await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam"));
      assert.equal(only(joined.teams).id, teamId);
      assert.equal((await loadRemoteConfig(sam.configPath))?.hosts.length, 2);
    } finally {
      warned.mock.restore();
    }
  });

  test("加电脑：拒 config-damaged，一次 ssh 都没有，原件不动；修好之后加得进去，文件里原有的关联都还在", async () => {
    const { alex, teamId, computers } = await alexTeam();
    const third = await computer("orbita-t1@thirdbox", [ALEX_KEY]);
    computers.push(third);
    const config = await loadRemoteConfig(alex.configPath);
    const host = config?.hosts[0];
    assert.ok(host !== undefined && host.me !== null);
    const link = { linkId: "lk-0123456789abcdef", localWorkspaceId: "0a0a0a0a-0000-4000-8000-000000000001", computerId: host.id, cloudWorkspaceId: "ws-0123456789ab", cloudWorkspaceName: "game", ownerId: host.me.id, linkedAt: 1, pendingUnlink: false };
    await saveRemoteConfig(alex.configPath, { hosts: config?.hosts ?? [], links: [link] });
    const good = await readFile(alex.configPath, "utf8");
    const raw = JSON.parse(good) as { links: Record<string, unknown>[] };
    const first = raw.links[0];
    if (first !== undefined) first["ownerId"] = 7;
    const spoiled = JSON.stringify(raw);
    await writeFile(alex.configPath, spoiled);
    const sent: string[] = [];
    const alexExec = executor(computers, ALEX_KEY);
    const svc = new TeamService({
      configPath: alex.configPath,
      exec: (request) => {
        sent.push(request.target);
        return alexExec(request);
      },
      storePath: join(dirname(alex.configPath), "remote-teams.json"),
      localKeys: async () => [ALEX_KEY],
    });
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const refused = await svc.addComputer(teamId, { name: "thirdbox", ssh: third.ssh, claudeConfigDir: null });
      assert.equal(refused.ok ? null : refused.failure, "config-damaged");
      assert.deepEqual(sent, [], "什么都没发给那台电脑");
      assert.equal(await readFile(alex.configPath, "utf8"), spoiled);
      await writeFile(alex.configPath, good);
      ok(await svc.addComputer(teamId, { name: "thirdbox", ssh: third.ssh, claudeConfigDir: null }));
      const after = await loadRemoteConfig(alex.configPath);
      assert.equal(after?.hosts.length, 3);
      assert.deepEqual(after?.links.map((each) => each.linkId), [link.linkId], "原有的关联一条不少");
    } finally {
      warned.mock.restore();
    }
  });
});

/** 读 remote.json 时系统报 EBUSY（别的程序独占着）；hold(false) 照常读 */
function holdRead(configPath: string): { hold: (held: boolean) => void; restore: () => void } {
  let held = false;
  const real = fsp.readFile;
  mock.method(fsp, "readFile", (async (path: unknown, ...rest: unknown[]) => {
    if (held && path === configPath) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${configPath}'`), { code: "EBUSY" });
    return (real as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof fsp.readFile);
  syncBuiltinESMExports();
  return {
    hold: (next) => void (held = next),
    restore: () => {
      mock.restoreAll();
      syncBuiltinESMExports();
    },
  };
}

describe("本机 remote.json 读不出来：从团队里去掉一台电脑", { skip: POSIX_ONLY }, () => {
  /** 跟 index.ts 接的一样：本机不再用这台交给设置页去删，设置页说 remote.json 读不出来就抛 RemoteConfigDamaged */
  function alexAgain(alex: Device, computers: Computer[], hold: (held: boolean) => void, holdAtRemove: number | null): { service: TeamService; edits: () => number; removedLocally: string[] } {
    let edits = 0;
    let removes = 0;
    const removedLocally: string[] = [];
    const exec = executor(computers, ALEX_KEY);
    const setup = new CloudSetupService({ configPath: alex.configPath, requestSidebarSync: () => undefined, onComputerRemoved: (id) => void removedLocally.push(id) });
    const service = new TeamService({
      configPath: alex.configPath,
      exec: (request) => {
        if (helperRequestOf(request)?.cmd === "team-edit") edits += 1;
        return exec(request);
      },
      storePath: join(dirname(alex.configPath), "remote-teams.json"),
      localKeys: async () => [ALEX_KEY],
      removeHost: async (id) => {
        removes += 1;
        if (removes === holdAtRemove) hold(true);
        if ((await setup.remove(id)).configUnreadable === true) throw new RemoteConfigDamaged(null);
      },
    });
    return { service, edits: () => edits, removedLocally };
  }

  test("一开始就读不出（有一条读不懂、或整个打不开）：拒 config-damaged，一次 team-edit 都没发，原件不动、团队里两台都在", async () => {
    const { alex, teamId, computers } = await alexTeam();
    const labId = only(await alex.service.list()).computers.find((c) => c.name === "labbox")?.id ?? "";
    const good = await readFile(alex.configPath, "utf8");
    const raw = JSON.parse(good) as { hosts: Record<string, unknown>[]; links: unknown[] };
    raw.links = [{ linkId: "lk-0123456789abcdef", ownerId: 7 }];
    const spoiled = JSON.stringify(raw);
    const lock = holdRead(alex.configPath);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      for (const way of ["one entry unreadable", "EBUSY"] as const) {
        const again = alexAgain(alex, computers, lock.hold, null);
        if (way === "one entry unreadable") await writeFile(alex.configPath, spoiled);
        else lock.hold(true);
        const refused = await again.service.removeComputer(teamId, labId);
        assert.equal(refused.ok ? null : refused.failure, "config-damaged", `${way}: ${JSON.stringify(refused)}`);
        assert.doesNotMatch(JSON.stringify(refused), /EBUSY/, way);
        assert.equal(again.edits(), 0, `${way}: no team-edit was sent`);
        assert.deepEqual(again.removedLocally, [], way);
        lock.hold(false);
        assert.equal(await readFile(alex.configPath, "utf8"), way === "EBUSY" ? good : spoiled, way);
        await writeFile(alex.configPath, good);
        assert.deepEqual(only(await again.service.list()).computers.map((c) => c.name), ["gpubox", "labbox"], way);
      }
    } finally {
      warned.mock.restore();
      lock.restore();
    }
  });

  /** 本机删这台有两处：team-edit 之后那一轮同步（它已不在团队里），之后 removeComputer 自己再删一次 */
  for (const [at, moment] of [
    [1, "the sync right after team-edit"],
    [2, "removeComputer's own removal"],
  ] as const) {
    test(`那台上已经去掉、本机删它时 remote.json 打不开（${moment}）：回 config-damaged 不抛，说的不是系统原话`, async () => {
      const { alex, teamId, computers } = await alexTeam();
      const labId = only(await alex.service.list()).computers.find((c) => c.name === "labbox")?.id ?? "";
      const lock = holdRead(alex.configPath);
      const warned = mock.method(console, "warn", () => undefined);
      try {
        const again = alexAgain(alex, computers, lock.hold, at);
        let result: TeamResult | null = null;
        await assert.doesNotReject(async () => {
          result = await again.service.removeComputer(teamId, labId);
        });
        const refused = result as TeamResult | null;
        assert.equal(refused?.ok === false ? refused.failure : null, "config-damaged", JSON.stringify(refused));
        assert.doesNotMatch(JSON.stringify(refused), /EBUSY/);
        assert.equal(again.edits(), 1, "the team-edit went out before the file was held");
        assert.equal(again.removedLocally.length, at === 1 ? 0 : 1, "only the removal made before the file was held went through");
      } finally {
        warned.mock.restore();
        lock.restore();
      }
    });
  }
});

describe("本机 remote.json 读不出来：加入团队不用连任何电脑就拒（Windows 上也跑）", () => {
  test("不是 JSON、或有一条读不出来：加入回 config-damaged，执行器一次都没调，原件一个字节不动，邀请的临时钥匙留着", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-team-unreadable-"));
    const configPath = join(dir, "remote.json");
    const sent: string[] = [];
    let dropped = 0;
    const svc = new TeamService({
      configPath,
      exec: async (request) => {
        sent.push(request.target);
        return { code: 255, stdout: "", stderr: "not expected", timedOut: false, spawnError: null };
      },
      storePath: join(dir, "remote-teams.json"),
      localKeys: async () => [SAM_KEY],
      dropTeamInvite: async () => {
        dropped += 1;
      },
    });
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const entry = JSON.stringify({ hosts: [{ id: "h-gpubox", name: "gpubox", ssh: "orbita-t1@gpubox", claudeConfigDir: null, me: { id: 7 } }], links: [] });
      for (const spoiled of ["{ 坏的", entry]) {
        await writeFile(configPath, spoiled);
        const refused = await svc.join({ name: "gpubox", ssh: "orbita-t1@gpubox", claudeConfigDir: null }, "Sam");
        assert.equal(refused.ok ? null : refused.failure, "config-damaged");
        assert.equal(await readFile(configPath, "utf8"), spoiled);
      }
      assert.deepEqual(sent, []);
      assert.equal(dropped, 0, "同一份码修好之后还能用");
    } finally {
      warned.mock.restore();
    }
  });
});

/** 只给下面这一格：team-put 在写 team.json 之前停下（写 paused、等 go），写 team.json 失败 */
const PAUSING_WRAPPER = String.raw`import os, sys, time, errno
helper = sys.argv[1]
pause_dir = os.environ["PAUSE_DIR"]
held = []
real_replace = os.replace
def replace(src, dst, *args, **kwargs):
    if os.path.basename(str(dst)) == "team.json":
        if not held:
            held.append(1)
            with open(os.path.join(pause_dir, "paused"), "w") as handle:
                handle.write("1")
            deadline = time.time() + 120
            while not os.path.exists(os.path.join(pause_dir, "go")) and os.path.isdir(pause_dir) and time.time() < deadline:
                time.sleep(0.01)
        raise OSError(errno.ENOSPC, "No space left on device", str(dst))
    return real_replace(src, dst, *args, **kwargs)
os.replace = replace
sys.argv = [helper] + sys.argv[2:]
with open(helper, "r", encoding="utf-8") as handle:
    source = handle.read()
exec(compile(source, helper, "exec"), {"__name__": "__main__", "__file__": helper})
`;

describe("团队同步：那台的 team-put 回了错，不默默吞掉", { skip: POSIX_ONLY }, () => {
  test("labbox 上 team-put 补回 Alex 那一行之后写 team.json 失败、这期间 invites.json 坏了：日志里有一条带 labbox、invites.json 与 authorized_keys 的警告，那一行撤掉", async () => {
    const { alex, lab, gpu } = await alexTeam();
    const labKeys = join(lab.rig.home, ".ssh", "authorized_keys");
    await writeFile(labKeys, (await authorized(lab)).split("\n").filter((line) => !line.startsWith(ALEX_KEY)).join("\n"));
    const pauseDir = await mkdtemp(join(lab.rig.root, "pause-"));
    const wrapper = join(lab.rig.root, "pausing-wrapper.py");
    await writeFile(wrapper, PAUSING_WRAPPER, "utf8");
    const armed = join(pauseDir, "armed");
    // labbox 上的 python3 换成一层：armed 在时（只给它收到的那一次 team-put）经包装跑助手，否则照常
    const shim = join(lab.rig.fakeBin, "python3");
    await writeFile(shim, `#!/bin/sh\nPATH="\${PATH#*:}"\nif [ -f '${armed}' ]; then rm -f '${armed}'; PAUSE_DIR='${pauseDir}' exec python3 '${wrapper}' "$@"; fi\nexec python3 "$@"\n`, { mode: 0o755 });
    let once = true;
    const exec: SshExecutor = async (request) => {
      const at = [gpu, lab].find((each) => each.ssh === request.target);
      if (at === undefined) return { code: 255, stdout: "", stderr: "unknown host", timedOut: false, spawnError: null };
      if (at === lab && once && (request.stdin ?? "").startsWith('{"cmd":"team-put"')) {
        once = false;
        await writeFile(armed, "1");
      }
      return at.rig.exec(request);
    };
    const svc = new TeamService({ configPath: alex.configPath, exec, storePath: join(dirname(alex.configPath), "remote-teams.json"), localKeys: async () => [ALEX_KEY] });
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const syncing = svc.sync();
      const deadline = Date.now() + 60_000;
      while (!(await fsp.stat(join(pauseDir, "paused")).then(() => true, () => false))) {
        assert.ok(Date.now() < deadline, "team-put on labbox never reached the team.json write");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok((await authorized(lab)).includes(ALEX_KEY), "team-put put Alex's line back before it stopped");
      await writeFile(join(lab.rig.home, ".orbita-shared", "invites.json"), '{"invites": [', "utf8");
      await writeFile(join(pauseDir, "go"), "1");
      await syncing;
      const lines = warned.mock.calls.map((call) => String(call.arguments[0]));
      const said = lines.find((line) => line.includes("labbox") && line.includes("left half-changed"));
      assert.ok(said !== undefined, JSON.stringify(lines));
      assert.match(said, /invites\.json/);
      assert.match(said, /authorized_keys/);
      assert.equal((await authorized(lab)).includes(ALEX_KEY), false, "the line it added is gone again");
    } finally {
      warned.mock.restore();
    }
  });
});

describe("团队同步：两轮里别的 team-put 失败也留日志", { skip: POSIX_ONLY }, () => {
  type Fake = { code: number; stdout: string; stderr: string; timedOut: boolean; spawnError: null };
  const helperFailed: Fake = { code: 1, stdout: '{"ok": false, "error": {"code": "unreadable-file", "message": "~/.orbita-shared/team.json exists but could not be read; it was left as it is"}}\n', stderr: "", timedOut: false, spawnError: null };
  const unreachable: Fake = { code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null };

  /** 同 alexTeam 的 Alex，只是给 gpubox 的第 n 次 team-put 换成 fake 回的那样（null = 照常） */
  async function syncWith(fake: (nth: number) => Fake | null, before?: (setup: Awaited<ReturnType<typeof alexTeam>>) => Promise<void>): Promise<{ warns: string[]; gpuPuts: number }> {
    const setup = await alexTeam();
    await before?.(setup);
    const { alex, gpu, computers } = setup;
    const real = executor(computers, ALEX_KEY);
    let gpuPuts = 0;
    const exec: SshExecutor = async (request) => {
      if (request.target === gpu.ssh && helperRequestOf(request)?.cmd === "team-put") {
        gpuPuts += 1;
        const faked = fake(gpuPuts);
        if (faked !== null) return faked;
      }
      return real(request);
    };
    const svc = new TeamService({ configPath: alex.configPath, exec, storePath: join(dirname(alex.configPath), "remote-teams.json"), localKeys: async () => [ALEX_KEY] });
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await svc.sync();
      return { warns: warned.mock.calls.map((call) => String(call.arguments[0])), gpuPuts };
    } finally {
      warned.mock.restore();
    }
  }

  /** labbox 上直接改了团队名：第一轮 gpubox 拿到的是旧的，第二轮要再交给它 */
  async function renamedOnLab({ alex, lab }: Awaited<ReturnType<typeof alexTeam>>): Promise<void> {
    const me = (await loadRemoteConfig(alex.configPath))?.hosts[0]?.me?.id;
    assert.ok(me !== undefined);
    const helperPath = await ensureHelper(lab.rig.exec, lab.ssh);
    await callHelper(lab.rig.exec, lab.ssh, helperPath, { cmd: "team-edit", args: { identityId: me, keys: [ALEX_KEY], edit: { kind: "rename", name: "Lab team 2" } } });
  }

  test("第一轮 gpubox 交成了、第二轮再交时助手回了错：警告带 gpubox 与助手原话", async () => {
    const { warns, gpuPuts } = await syncWith((nth) => (nth === 2 ? helperFailed : null), renamedOnLab);
    assert.equal(gpuPuts, 2, "the second round went to gpubox");
    const said = warns.find((line) => line.includes("gpubox"));
    assert.ok(said !== undefined, JSON.stringify(warns));
    assert.match(said, /unreadable-file/);
    assert.match(said, /team\.json exists but could not be read/);
  });

  test("第二轮再交时 gpubox 连不上：不记警告（电脑那一行显示离线）", async () => {
    const { warns, gpuPuts } = await syncWith((nth) => (nth === 2 ? unreachable : null), renamedOnLab);
    assert.equal(gpuPuts, 2);
    assert.deepEqual(warns.filter((line) => line.includes("team-put")), []);
  });

  test("第一轮 gpubox 的 team-put 回的形状不对：警告带 gpubox，这一台这一轮跳过", async () => {
    const { warns } = await syncWith((nth) => (nth === 1 ? { code: 0, stdout: '{"ok": true, "data": {"team": null}}\n', stderr: "", timedOut: false, spawnError: null } : null));
    const said = warns.find((line) => line.includes("gpubox"));
    assert.ok(said !== undefined, JSON.stringify(warns));
    assert.match(said, /形状不对/);
  });
});

describe("团队同步：那台的团队记录只改了一半，界面读的团队列表里那台带着那几份文件", { skip: POSIX_ONLY }, () => {
  const halfChanged = {
    code: 1,
    stdout: '{"ok": false, "error": {"code": "internal", "message": "left half-changed: ~/.orbita-shared/people.json, ~/.ssh/authorized_keys (OSError: [Errno 28] No space left on device)"}}\n',
    stderr: "",
    timedOut: false,
    spawnError: null,
  };

  test("前两轮 gpubox 的 team-put 都说改了一半：两轮推出去的列表里 gpubox 都带着那两份；第三轮交成了就没了；labbox 一直不带", async () => {
    const { alex, gpu, computers } = await alexTeam();
    const real = executor(computers, ALEX_KEY);
    let failing = true;
    const exec: SshExecutor = async (request) => {
      if (failing && request.target === gpu.ssh && helperRequestOf(request)?.cmd === "team-put") return halfChanged;
      return real(request);
    };
    const pushed: CloudTeams[] = [];
    const svc = new TeamService({ configPath: alex.configPath, exec, storePath: join(dirname(alex.configPath), "remote-teams.json"), localKeys: async () => [ALEX_KEY], onChanged: (teams) => pushed.push(teams) });
    const warned = mock.method(console, "warn", () => undefined);
    const half = (teams: CloudTeams): Record<string, string[] | undefined> => Object.fromEntries(only(teams).computers.map((each) => [each.name, each.halfChanged]));
    try {
      for (const round of [1, 2]) {
        ok(await svc.sync());
        assert.deepEqual(half(pushed.at(-1) ?? { teams: [] }), { gpubox: ["~/.orbita-shared/people.json", "~/.ssh/authorized_keys"], labbox: undefined }, `round ${String(round)}`);
        assert.deepEqual(half(await svc.list()), half(pushed.at(-1) ?? { teams: [] }));
      }
      failing = false;
      ok(await svc.sync());
      assert.deepEqual(half(pushed.at(-1) ?? { teams: [] }), { gpubox: undefined, labbox: undefined }, "a later team-put that went through clears it");
    } finally {
      warned.mock.restore();
    }
  });

  test("gpubox 的 team-put 交成了、却说 authorized_keys 没改成（halfChanged）：两轮都带着它；之后不说了就没了", async () => {
    const { alex, gpu, computers } = await alexTeam();
    const real = executor(computers, ALEX_KEY);
    let failing = true;
    const exec: SshExecutor = async (request) => {
      const result = await real(request);
      if (!failing || request.target !== gpu.ssh || helperRequestOf(request)?.cmd !== "team-put") return result;
      const reply = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as { ok: boolean; data: Record<string, unknown> };
      return { ...result, stdout: `${JSON.stringify({ ...reply, data: { ...reply.data, halfChanged: ["~/.ssh/authorized_keys"] } })}\n` };
    };
    const pushed: CloudTeams[] = [];
    const svc = new TeamService({ configPath: alex.configPath, exec, storePath: join(dirname(alex.configPath), "remote-teams.json"), localKeys: async () => [ALEX_KEY], onChanged: (teams) => pushed.push(teams) });
    const half = (teams: CloudTeams): Record<string, string[] | undefined> => Object.fromEntries(only(teams).computers.map((each) => [each.name, each.halfChanged]));
    for (const round of [1, 2]) {
      ok(await svc.sync());
      assert.deepEqual(half(await svc.list()), { gpubox: ["~/.ssh/authorized_keys"], labbox: undefined }, `round ${String(round)}`);
    }
    failing = false;
    ok(await svc.sync());
    assert.deepEqual(half(await svc.list()), { gpubox: undefined, labbox: undefined });
  });

  test("老助手的回话、或别的错：不带这一项", async () => {
    const { alex, gpu, computers } = await alexTeam();
    const real = executor(computers, ALEX_KEY);
    const exec: SshExecutor = async (request) => {
      if (request.target === gpu.ssh && helperRequestOf(request)?.cmd === "team-put") {
        return { ...halfChanged, stdout: '{"ok": false, "error": {"code": "unreadable-file", "message": "~/.orbita-shared/team.json exists but could not be read; it was left as it is"}}\n' };
      }
      return real(request);
    };
    const svc = new TeamService({ configPath: alex.configPath, exec, storePath: join(dirname(alex.configPath), "remote-teams.json"), localKeys: async () => [ALEX_KEY] });
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const teams = ok(await svc.sync()).teams;
      assert.deepEqual(only(teams).computers.map((each) => "halfChanged" in each), [false, false]);
    } finally {
      warned.mock.restore();
    }
  });
});

describe("团队改动时那台回 no-identity：不说「你已经被移出这个团队」", { skip: POSIX_ONLY }, () => {
  test("改团队名，gpubox 回 no-identity（名册里没有这个 id）：失败是 invalid，不是 removed", async () => {
    const { alex, computers } = await alexTeam();
    const real = executor(computers, ALEX_KEY);
    const exec: SshExecutor = async (request) => {
      if (helperRequestOf(request)?.cmd === "team-edit") {
        return { code: 1, stdout: '{"ok": false, "error": {"code": "no-identity", "message": "no name chosen on this linked computer yet"}}\n', stderr: "", timedOut: false, spawnError: null };
      }
      return real(request);
    };
    const svc = new TeamService({ configPath: alex.configPath, exec, storePath: join(dirname(alex.configPath), "remote-teams.json"), localKeys: async () => [ALEX_KEY] });
    const teamId = only(await svc.list()).id;
    const result = await svc.rename(teamId, "Lab team 2");
    assert.equal(result.ok, false);
    assert.equal(result.ok ? null : result.failure, "invalid");
  });
});

/**
 * 一个「等」= 本机读一次盘（fsp.readFile）或问一次互联电脑（执行器的回话）。第 k 个等完、交回之前的那一刻关掉互联，
 * 记下那一刻 remote.json 与团队账的字节；之后数广播、侧栏同步、去掉本机电脑、认主机密钥各叫了几次，数写这两份文件（rename 到它们）几次
 */
interface OffAt {
  exec: SshExecutor;
  /** 关的那一刻两份文件的样子；没走到第 k 个等 = null */
  atOff: () => { config: string | null; store: string | null } | null;
  after: { broadcasts: number; sidebarSyncs: number; removed: number; trusted: number };
  writes: { config: number; store: number };
  restore: () => void;
}

function offAt(k: number, interconnect: InterconnectSwitchControl, exec: SshExecutor, configPath: string, storePath: string): OffAt {
  let seen = 0;
  let snapshot: { config: string | null; store: string | null } | null = null;
  const bytes = (path: string): string | null => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };
  const tick = (): void => {
    seen += 1;
    if (seen !== k) return;
    interconnect.set(false);
    snapshot = { config: bytes(configPath), store: bytes(storePath) };
  };
  const writes = { config: 0, store: 0 };
  const realReadFile = fsp.readFile;
  const realRename = fsp.rename;
  mock.method(fsp, "readFile", async (...args: Parameters<typeof realReadFile>) => {
    const out = await realReadFile(...args);
    tick();
    return out;
  });
  mock.method(fsp, "rename", async (...args: Parameters<typeof realRename>) => {
    await realRename(...args);
    if (args[1] === configPath) writes.config += 1;
    if (args[1] === storePath) writes.store += 1;
  });
  syncBuiltinESMExports();
  return {
    exec: async (request) => {
      const out = await exec(request);
      tick();
      return out;
    },
    atOff: () => snapshot,
    after: { broadcasts: 0, sidebarSyncs: 0, removed: 0, trusted: 0 },
    writes,
    restore: () => {
      mock.restoreAll();
      syncBuiltinESMExports();
    },
  };
}

function offService(at: OffAt, interconnect: InterconnectSwitchControl, configPath: string, storePath: string, key: string): TeamService {
  const off = (): boolean => !interconnect.on();
  return new TeamService({
    configPath,
    exec: gateExecutor(interconnect, at.exec),
    storePath,
    localKeys: async () => [key],
    interconnect,
    onChanged: () => void (off() && (at.after.broadcasts += 1)),
    requestSidebarSync: () => void (off() && (at.after.sidebarSyncs += 1)),
    removeHost: async () => void (off() && (at.after.removed += 1)),
    trustHost: async () => void (off() && (at.after.trusted += 1)),
  });
}

function assertNothingAfterOff(at: OffAt, configPath: string, storePath: string, label: string): void {
  const before = at.atOff();
  assert.ok(before !== null, label);
  const now = (path: string): string | null => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };
  assert.equal(now(configPath), before.config, `${label}：关了之后 remote.json 没写`);
  assert.equal(now(storePath), before.store, `${label}：关了之后团队账没写`);
  assert.deepEqual(at.after, { broadcasts: 0, sidebarSyncs: 0, removed: 0, trusted: 0 }, `${label}：关了之后不广播、不叫侧栏同步、不去掉电脑、不认主机密钥`);
}

describe("总开关在每一个等的地方关掉：之后什么都不写、不广播；开回来，下一轮把这件事做一次", { skip: POSIX_ONLY }, () => {
  test("同步（团队里有一台本机还没有：补进 remote.json、交 team-put、记团队账、广播）：第 1…n 个等关掉都一样；开回来同步一次补齐，再同步不写 remote.json、团队账只写一次", async () => {
    const { alex, lab, computers } = await alexTeam();
    const configPath = alex.configPath;
    const storePath = join(dirname(configPath), "remote-teams.json");
    const all = (await loadRemoteConfig(configPath))?.hosts ?? [];
    await saveRemoteConfig(configPath, { hosts: all.filter((host) => host.ssh !== lab.ssh), links: [] });
    const configStart = await readFile(configPath, "utf8");
    const storeStart = await readFile(storePath, "utf8");
    let k = 1;
    for (; k < 200; k += 1) {
      await writeFile(configPath, configStart);
      await writeFile(storePath, storeStart);
      const interconnect = createInterconnectSwitch(true);
      const at = offAt(k, interconnect, executor(computers, ALEX_KEY), configPath, storePath);
      try {
        await offService(at, interconnect, configPath, storePath, ALEX_KEY).sync();
      } finally {
        at.restore();
      }
      if (at.atOff() === null) break;
      assertNothingAfterOff(at, configPath, storePath, `第 ${k} 个等`);
      interconnect.set(true);
      const service = offService(at, interconnect, configPath, storePath, ALEX_KEY);
      const team = only(ok(await service.sync()).teams);
      const labs = ((await loadRemoteConfig(configPath))?.hosts ?? []).filter((host) => host.ssh === lab.ssh);
      assert.equal(labs.length, 1, `第 ${k} 个等：开回来那一轮把 labbox 补进来，只一台`);
      assert.equal(team.computers.find((computer) => computer.name === "labbox")?.localId, labs[0]?.id, `第 ${k} 个等`);
      const counted = offAt(0, interconnect, executor(computers, ALEX_KEY), configPath, storePath);
      try {
        ok(await offService(counted, interconnect, configPath, storePath, ALEX_KEY).sync());
      } finally {
        counted.restore();
      }
      assert.deepEqual(counted.writes, { config: 0, store: 1 }, `第 ${k} 个等：之后的同步不再写 remote.json，团队账只写收尾那一次`);
    }
    assert.ok(k > 10, `只走到第 ${k} 个等`);
  });

  test("迁移（本机还没归到团队的旧电脑，team-get 让那边定下团队）：第 1…n 个等关掉，之后什么都不写、不广播；开回来同步一次归好", async () => {
    const { alex, computers } = await alexTeam();
    const hosts = (await loadRemoteConfig(alex.configPath))?.hosts ?? [];
    let k = 1;
    for (; k < 200; k += 1) {
      const fresh = await device(computers, ALEX_KEY, hosts);
      const configPath = fresh.configPath;
      const storePath = join(dirname(configPath), "remote-teams.json");
      const interconnect = createInterconnectSwitch(true);
      const at = offAt(k, interconnect, executor(computers, ALEX_KEY), configPath, storePath);
      try {
        await offService(at, interconnect, configPath, storePath, ALEX_KEY).sync();
      } finally {
        at.restore();
      }
      if (at.atOff() === null) break;
      assertNothingAfterOff(at, configPath, storePath, `第 ${k} 个等`);
      interconnect.set(true);
      const team = only(ok(await offService(at, interconnect, configPath, storePath, ALEX_KEY).sync()).teams);
      assert.deepEqual(team.computers.map((computer) => computer.localId).sort(), hosts.map((host) => host.id).sort(), `第 ${k} 个等`);
    }
    assert.ok(k > 5, `只走到第 ${k} 个等`);
  });

  test("往团队里加一台（B-5，加电脑不算豁免）：第 1…n 个等关掉，之后不写 remote.json、团队账，不叫侧栏同步、不广播，关在收尾之前的回「互联关了」；开回来再加一次（remote.json 已经记下的，同步一轮归队），那台只一台、id 是那边记下的那个", async () => {
    let k = 1;
    for (; k < 200; k += 1) {
      const gpu = await computer("orbita-t1@gpubox", [ALEX_KEY]);
      const third = await computer("orbita-t1@thirdbox", [ALEX_KEY]);
      const computers = [gpu, third];
      const alex = await device(computers, ALEX_KEY);
      const created = ok(await alex.service.create("Lab team", "Alex"));
      ok(await alex.service.addComputer(created.teamId, { name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }));
      const configPath = alex.configPath;
      const storePath = join(dirname(configPath), "remote-teams.json");
      const configStart = await readFile(configPath, "utf8");
      const interconnect = createInterconnectSwitch(true);
      const at = offAt(k, interconnect, executor(computers, ALEX_KEY), configPath, storePath);
      let result: Awaited<ReturnType<TeamService["addComputer"]>>;
      try {
        result = await offService(at, interconnect, configPath, storePath, ALEX_KEY).addComputer(created.teamId, { name: "thirdbox", ssh: third.ssh, claudeConfigDir: null });
      } finally {
        at.restore();
      }
      if (at.atOff() === null) break;
      assertNothingAfterOff(at, configPath, storePath, `第 ${k} 个等`);
      const settled = (await readFile(configPath, "utf8")) !== configStart;
      if (!settled) assert.deepEqual(result, { ok: false, failure: "offline", detail: INTERCONNECT_OFF_DETAIL }, `第 ${k} 个等`);
      interconnect.set(true);
      const back = offService(at, interconnect, configPath, storePath, ALEX_KEY);
      const again = await back.addComputer(created.teamId, { name: "thirdbox", ssh: third.ssh, claudeConfigDir: null });
      if (settled) {
        assert.equal(again.ok ? null : again.failure, "duplicate", `第 ${k} 个等：remote.json 里已经有它`);
        ok(await back.sync());
      } else ok(again);
      const thirds = ((await loadRemoteConfig(configPath))?.hosts ?? []).filter((host) => host.ssh === third.ssh);
      assert.equal(thirds.length, 1, `第 ${k} 个等`);
      const self = (JSON.parse(await readFile(join(third.rig.home, ".orbita-shared", "team.json"), "utf8")) as { self: string }).self;
      const teams = (await alex.service.list()).teams;
      assert.deepEqual(teams.map((each) => each.name), ["Lab team"], `第 ${k} 个等：没有多出来的待归队电脑`);
      assert.equal(teams[0]?.computers.find((each) => each.id === self)?.localId, thirds[0]?.id, `第 ${k} 个等：本机记的是那边自己的那个 id`);
      assert.equal(teams[0]?.computers.length, 2, `第 ${k} 个等：团队里只有这两台`);
    }
    assert.ok(k > 5, `只走到第 ${k} 个等`);
  });

  test("改角色（在一台上 team-edit、再带到别的电脑）：第 1…n 个等关掉，之后什么都不写、不广播，回「互联关了」或已经做完；开回来再改一次照常", async () => {
    const { alex, teamId, samId, computers } = await withSam();
    const configPath = alex.configPath;
    const storePath = join(dirname(configPath), "remote-teams.json");
    const configStart = await readFile(configPath, "utf8");
    const storeStart = await readFile(storePath, "utf8");
    let k = 1;
    for (; k < 200; k += 1) {
      await writeFile(configPath, configStart);
      await writeFile(storePath, storeStart);
      const role = k % 2 === 0 ? "inviter" : "member";
      const interconnect = createInterconnectSwitch(true);
      const at = offAt(k, interconnect, executor(computers, ALEX_KEY), configPath, storePath);
      let result: TeamResult;
      try {
        result = await offService(at, interconnect, configPath, storePath, ALEX_KEY).setRole(teamId, samId, role);
      } finally {
        at.restore();
      }
      if (at.atOff() === null) break;
      assertNothingAfterOff(at, configPath, storePath, `第 ${k} 个等`);
      if (!result.ok) assert.deepEqual(result, { ok: false, failure: "offline", detail: INTERCONNECT_OFF_DETAIL }, `第 ${k} 个等`);
      interconnect.set(true);
      const team = only(ok(await offService(at, interconnect, configPath, storePath, ALEX_KEY).setRole(teamId, samId, role)).teams);
      assert.equal(team.members.find((member) => member.id === samId)?.role, role, `第 ${k} 个等`);
    }
    assert.ok(k > 5, `只走到第 ${k} 个等`);
  });

  test("补电脑（B-3）：remote.json 已经加上、团队账还没记的那一下关了，开回来时那台连不上：同步按同一个 ssh 地址把它归回团队；之后的同步不写 remote.json、团队账只写收尾那一次", async () => {
    const { alex, lab, computers } = await alexTeam();
    const configPath = alex.configPath;
    const storePath = join(dirname(configPath), "remote-teams.json");
    const all = (await loadRemoteConfig(configPath))?.hosts ?? [];
    await saveRemoteConfig(configPath, { hosts: all.filter((host) => host.ssh !== lab.ssh), links: [] });
    const interconnect = createInterconnectSwitch(true);
    const first = new TeamService({ configPath, exec: executor(computers, ALEX_KEY), storePath, localKeys: async () => [ALEX_KEY], interconnect, requestSidebarSync: () => interconnect.set(false) });
    await first.sync();
    const added = ((await loadRemoteConfig(configPath))?.hosts ?? []).find((host) => host.ssh === lab.ssh);
    assert.ok(added !== undefined);
    interconnect.set(true);
    lab.offline = true;
    for (const round of [1, 2, 3]) {
      const counted = offAt(0, interconnect, executor(computers, ALEX_KEY), configPath, storePath);
      let team: CloudTeam;
      try {
        team = only(ok(await offService(counted, interconnect, configPath, storePath, ALEX_KEY).sync()).teams);
      } finally {
        counted.restore();
      }
      assert.equal(team.computers.find((computer) => computer.name === "labbox")?.localId, added.id, `第 ${round} 轮`);
      assert.deepEqual(counted.writes, { config: 0, store: round === 1 ? 2 : 1 }, `第 ${round} 轮：归队那一轮多写一次团队账，之后只写收尾那一次`);
    }
    assert.deepEqual(((await loadRemoteConfig(configPath))?.hosts ?? []).filter((host) => host.ssh === lab.ssh).map((host) => host.id), [added.id]);
  });

  test("加入：半路关了，团队邀请的临时钥匙留着（开回来同一份码还能用）；开回来走完才删", async () => {
    const { alex, teamId, gpu, computers } = await alexTeam();
    ok(await alex.service.inviteCreate(teamId));
    await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), `${await authorized(gpu)}${SAM_KEY}\n`);
    const interconnect = createInterconnectSwitch(true);
    let drops = 0;
    const sam = await device(computers, SAM_KEY, [], {
      interconnect,
      dropTeamInvite: async () => void (drops += 1),
      redeemTeamInvite: async () => {
        interconnect.set(false);
        return { ok: true, added: true };
      },
    });
    await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam");
    assert.equal(drops, 0);
    interconnect.set(true);
    await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam");
    assert.equal(drops, 1);
  });

  test("豁免只有这几样：建团队、还没有电脑时改名（都不连互联电脑）关着照写、不广播；加入时用码连上的那一台照记（另有测试）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-team-device-"));
    const configPath = join(dir, "remote.json");
    const storePath = join(dir, "remote-teams.json");
    await saveRemoteConfig(configPath, { hosts: [], links: [] });
    const interconnect = createInterconnectSwitch(false);
    let broadcasts = 0;
    const service = new TeamService({ configPath, exec: gateExecutor(interconnect, executor([], ALEX_KEY)), storePath, localKeys: async () => [ALEX_KEY], interconnect, onChanged: () => void (broadcasts += 1) });
    const created = ok(await service.create("Lab team", "Alex"));
    ok(await service.rename(created.teamId, "Lab two"));
    assert.equal(only(await service.list()).name, "Lab two");
    assert.equal(broadcasts, 0);
  });
});
