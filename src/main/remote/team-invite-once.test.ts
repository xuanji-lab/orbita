/**
 * 团队的邀请码全队只能用一次：几台「电脑」是 test-rig 的临时家目录（真的助手、真的 invites.json / team.json / authorized_keys），
 * 用码登记走真的登记命令——authorized_keys 里临时钥那一行的 command="…" 照 sshd 的做法交给 sh -c，stdin 是被邀请方的公钥。
 * 执行器按设备的公钥在不在那台的 authorized_keys 里决定让不让进。「老助手」是 1763090c 那一版的助手源码（git 里取）。
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeInviteCode } from "../../shared/invite-code.ts";
import type { CloudInviteRedeemResult } from "../../shared/remote-setup.ts";
import type { CloudTeams } from "../../shared/remote-team.ts";
import { loadRemoteConfig, saveRemoteConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { inviteKeyPair } from "./invite-keys.ts";
import { redeemOutcome, takenByAnother } from "./invite-redeem.ts";
import type { LocalRunResult } from "./local-run.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { TeamService } from "./team-service.ts";
import { makeTestRig, POSIX_ONLY, type TestRig } from "./test-rig.ts";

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

const ALEX_KEY = ed25519(1);
const SAM_KEY = ed25519(2);
const JO_KEY = ed25519(3);
const LEE_KEY = ed25519(5);
const KAI_KEY = ed25519(6);
const OLD_HELPER = "helper-000000000000.py";

interface Computer {
  rig: TestRig;
  ssh: string;
  offline: boolean;
  old: boolean;
}

async function computer(ssh: string, keys: string[], old = false): Promise<Computer> {
  const rig = await makeTestRig();
  rigs.push(rig);
  await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(rig.home, ".ssh", "authorized_keys"), keys.map((key) => `${key}\n`).join(""), { mode: 0o600 });
  if (old) {
    await mkdir(join(rig.home, ".orbita-shared", "bin"), { recursive: true, mode: 0o700 });
    await writeFile(join(rig.home, ".orbita-shared", "bin", OLD_HELPER), oldHelperSource(), { mode: 0o600 });
  }
  return { rig, ssh, offline: false, old };
}

let oldSource: string | null = null;
function oldHelperSource(): string {
  if (oldSource !== null) return oldSource;
  const text = execFileSync("git", ["show", "1763090c:src/main/remote/helper.ts"], { cwd: import.meta.dirname, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const start = text.indexOf("String.raw`") + "String.raw`".length;
  const end = text.lastIndexOf("`;");
  oldSource = text.slice(start, end);
  return oldSource;
}

async function authorized(at: Computer): Promise<string> {
  return readFile(join(at.rig.home, ".ssh", "authorized_keys"), "utf8").catch(() => "");
}

function bodyOf(key: string): string {
  return key.split(" ")[1] ?? "?";
}

/** 公钥不在那台的 authorized_keys 里就不让进，同 sshd。老助手的电脑上，--stdin 的请求交给老的那一份 */
function executor(computers: Computer[], key: string): SshExecutor {
  return async (request) => {
    const at = computers.find((each) => each.ssh === request.target);
    if (at === undefined || at.offline) return { code: 255, stdout: "", stderr: `ssh: connect to host ${request.target} port 22: Connection timed out`, timedOut: false, spawnError: null };
    if (!(await authorized(at)).includes(bodyOf(key))) return { code: 255, stdout: "", stderr: "Permission denied (publickey).", timedOut: false, spawnError: null };
    if (at.old && / --stdin$/.test(request.command)) return at.rig.exec({ ...request, command: request.command.replace(/helper-[0-9a-f]{12}\.py/, OLD_HELPER) });
    return at.rig.exec(request);
  };
}

/** 被邀请方用码在一台上登记自己的公钥：拿临时钥连（临时钥那一行不在 = sshd 拒），跑那一行的固定命令 */
async function redeem(at: Computer | undefined, code: string, key: string): Promise<CloudInviteRedeemResult> {
  const decoded = decodeInviteCode(code);
  assert.ok(decoded !== null);
  if (at === undefined || at.offline) return { ok: false, failure: "offline", detail: "timeout" };
  return redeemOutcome(await runInvite(at, code, key), decoded.expiresAt, Date.now());
}

/** 拿临时钥连那台：那一行不在 = sshd 拒；在就跑它的固定命令，stdin 是公钥 */
async function runInvite(at: Computer, code: string, key: string): Promise<LocalRunResult> {
  const decoded = decodeInviteCode(code);
  assert.ok(decoded !== null);
  const temp = bodyOf(inviteKeyPair(decoded.secret).publicLine);
  const line = (await authorized(at)).split("\n").find((each) => each.includes(temp) && each.startsWith("restrict,command="));
  if (line === undefined) return { code: 255, stdout: "", stderr: "Permission denied (publickey).", timedOut: false, spawnError: null };
  const match = /^restrict,command="((?:[^"\\]|\\.)*)" /.exec(line);
  assert.ok(match !== null);
  const command = (match[1] ?? "").replace(/\\(.)/g, "$1");
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { env: { HOME: at.rig.home, PATH: "/usr/bin:/bin" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (exit) => resolve({ code: exit, stdout, stderr }));
    child.stdin.end(`${key}\n`);
  });
  return { ...result, timedOut: false, spawnError: null };
}

interface Device {
  service: TeamService;
  storePath: string;
}

/** 老客户端：请求里没有 closedInvites，回的 closedInvites 也不看 */
function oldClient(exec: SshExecutor): SshExecutor {
  return async (request) => {
    let stdin = request.stdin;
    if (stdin !== undefined && / --stdin$/.test(request.command)) {
      const newline = stdin.indexOf("\n");
      const head = JSON.parse(stdin.slice(0, newline)) as { cmd: string; args: Record<string, unknown> };
      delete head.args["closedInvites"];
      stdin = `${JSON.stringify(head)}${stdin.slice(newline)}`;
    }
    const result = await exec({ ...request, ...(stdin === undefined ? {} : { stdin }) });
    const lines = result.stdout.split("\n").map((line) => {
      if (!line.startsWith("{")) return line;
      const reply = JSON.parse(line) as { data?: Record<string, unknown> };
      if (typeof reply.data === "object" && reply.data !== null) delete reply.data["closedInvites"];
      return JSON.stringify(reply);
    });
    return { ...result, stdout: lines.join("\n") };
  };
}

async function device(computers: Computer[], key: string, code: string | null = null, old = false): Promise<Device> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-invite-once-device-"));
  const configPath = join(dir, "remote.json");
  await saveRemoteConfig(configPath, { hosts: [], links: [] });
  const service = new TeamService({
    configPath,
    exec: old ? oldClient(executor(computers, key)) : executor(computers, key),
    storePath: join(dir, "remote-teams.json"),
    localKeys: async () => [key],
    removeHost: async (id) => {
      const config = await loadRemoteConfig(configPath);
      if (config !== null) await saveRemoteConfig(configPath, { hosts: config.hosts.filter((host) => host.id !== id), links: [] });
    },
    ...(code === null
      ? {}
      : {
          redeemTeamInvite: (ssh: string) => redeem(computers.find((each) => each.ssh === ssh), code, key),
          inviteTaken: async (ssh: string) => {
            const at = computers.find((each) => each.ssh === ssh);
            return at !== undefined && !at.offline && takenByAnother(await runInvite(at, code, key));
          },
        }),
  });
  return { service, storePath: join(dir, "remote-teams.json") };
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

function names(teams: CloudTeams): string[] {
  return (teams.teams[0]?.members ?? []).map((member) => member.name).sort();
}

async function roster(at: Computer): Promise<string[]> {
  const people = JSON.parse(await readFile(join(at.rig.home, ".orbita-shared", "people.json"), "utf8")) as { people: { name: string }[] };
  return people.people.map((person) => person.name).sort();
}

interface InviteEntry {
  state: string;
  uses?: { by: string; at: number }[];
}

async function invites(at: Computer): Promise<InviteEntry[]> {
  return (JSON.parse(await readFile(join(at.rig.home, ".orbita-shared", "invites.json"), "utf8")) as { invites: InviteEntry[] }).invites;
}

async function setup(old: { lab?: boolean; alex?: boolean } = {}): Promise<{ gpu: Computer; lab: Computer; computers: Computer[]; alex: Device; teamId: string; code: string }> {
  const gpu = await computer("orbita-t1@gpubox", [ALEX_KEY]);
  const lab = await computer("orbita-t1@labbox", [ALEX_KEY], old.lab === true);
  const computers = [gpu, lab];
  const alex = await device(computers, ALEX_KEY, null, old.alex === true);
  const teamId = ok(await alex.service.create("Lab team", "Alex")).teamId;
  ok(await alex.service.addComputer(teamId, { name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }));
  ok(await alex.service.addComputer(teamId, { name: "labbox", ssh: lab.ssh, claudeConfigDir: null }));
  const invite = ok(await alex.service.inviteCreate(teamId));
  assert.equal(invite.invite.computers.length, 2);
  return { gpu, lab, computers, alex, teamId, code: invite.code };
}

function joinAt(at: Computer, name: string, who: Device): ReturnType<TeamService["join"]> {
  return who.service.join({ name: at.ssh.split("@")[1] ?? "box", ssh: at.ssh, claudeConfigDir: null }, name);
}

describe("团队的邀请码：全队一次", { skip: POSIX_ONLY }, () => {
  test("评审的复现：两台、一份码、两把不同的公钥。Sam 在 gpubox 用了（labbox 当时连不上），之后有人同步过；Jo 再拿去 labbox：used，进不了名册，钥也没加上", async () => {
    const { gpu, lab, computers, alex, code } = await setup();
    lab.offline = true;
    ok(await redeem(gpu, code, SAM_KEY));
    const sam = await device(computers, SAM_KEY, code);
    const joined = ok(await joinAt(gpu, "Sam", sam));
    assert.deepEqual(joined.computers.map((each) => each.outcome), ["joined", "waiting"]);
    lab.offline = false;
    ok(await alex.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["tied"]);

    const jo = await redeem(lab, code, JO_KEY);
    assert.deepEqual([jo.ok, jo.ok ? null : jo.failure], [false, "used"]);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
    assert.equal((await authorized(gpu)).includes(bodyOf(JO_KEY)), false);
    assert.deepEqual(await roster(lab), ["Alex", "Sam"]);
    assert.deepEqual(await roster(gpu), ["Alex", "Sam"]);
    assert.deepEqual((await redeem(gpu, code, JO_KEY)).ok, false);
  });

  test("关上 labbox 的是任何一位成员的同步，不只是发码的人：Sam（普通成员）的 Orbita 把 gpubox 上「用过了」带过去", async () => {
    const { gpu, lab, computers, alex, teamId, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    const sam = await device(computers, SAM_KEY, code);
    ok(await joinAt(gpu, "Sam", sam));
    const second = ok(await alex.service.inviteCreate(teamId)).code;
    lab.offline = true;
    ok(await redeem(gpu, second, JO_KEY));
    const jo = await device(computers, JO_KEY, second);
    assert.deepEqual(ok(await joinAt(gpu, "Jo", jo)).computers.map((each) => each.outcome), ["joined", "waiting"]);
    lab.offline = false;
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["used", "open"]);
    ok(await sam.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["used", "tied"]);
    const kai = await redeem(lab, second, ed25519(4));
    assert.deepEqual([kai.ok, kai.ok ? null : kai.failure], [false, "used"]);
    assert.equal((await authorized(lab)).includes(bodyOf(ed25519(4))), false);
  });

  test("带话的 Orbita 记着：Alex 同步时只连得上 gpubox（记下「用过了」），后来 gpubox 关了机、labbox 连上了，Alex 下一次同步照样把 labbox 关上", async () => {
    const { gpu, lab, computers, alex, code } = await setup();
    lab.offline = true;
    ok(await redeem(gpu, code, SAM_KEY));
    ok(await joinAt(gpu, "Sam", await device(computers, SAM_KEY, code)));
    ok(await alex.service.sync());
    gpu.offline = true;
    lab.offline = false;
    ok(await alex.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["tied"]);
    assert.equal((await redeem(lab, code, JO_KEY)).ok, false);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
  });

  test("同一次加入里：加入的那台设备拿码到另一台登记，那一台也就用掉了", async () => {
    const { gpu, lab, computers, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    const sam = await device(computers, SAM_KEY, code);
    assert.deepEqual(ok(await joinAt(gpu, "Sam", sam)).computers.map((each) => each.outcome), ["joined", "joined"]);
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["used"]);
    assert.equal((await redeem(lab, code, JO_KEY)).ok, false);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
  });

  test("用了码的那个人在别的电脑上照样能把加入走完：labbox 先被同步关上（tied 到 Sam 的钥），Sam 再拿码去登记：成，不算第二次", async () => {
    const { gpu, lab, computers, alex, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    ok(await alex.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["tied"]);
    assert.equal((await redeem(lab, code, JO_KEY)).ok, false);
    const sam = await device(computers, SAM_KEY, code);
    const joined = ok(await joinAt(gpu, "Sam", sam));
    assert.deepEqual(joined.computers.map((each) => each.outcome), ["joined", "joined"]);
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["used"]);
    assert.deepEqual(await roster(lab), ["Alex", "Sam"]);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
  });

  test("两个人在两台上抢（谁都还不知道对方）：两人各自加入都只连得上自己那台；下一位连得上两台的成员一同步，at 早的 Sam 留下，Jo 的名册条目与钥匙在两台都没了", async () => {
    const { gpu, lab, computers, alex, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    await new Promise((resolve) => setTimeout(resolve, 20));
    ok(await redeem(lab, code, JO_KEY));
    const jo = await device(computers, JO_KEY, code);
    assert.deepEqual(ok(await joinAt(lab, "Jo", jo)).computers.map((each) => each.outcome), ["joined", "waiting"]);
    const sam = await device(computers, SAM_KEY, code);
    assert.deepEqual(ok(await joinAt(gpu, "Sam", sam)).computers.map((each) => each.outcome), ["joined", "waiting"]);
    assert.deepEqual(await roster(lab), ["Alex", "Jo"]);

    assert.deepEqual(names(ok(await alex.service.sync()).teams), ["Alex", "Sam"]);
    for (const at of [gpu, lab]) {
      assert.deepEqual(await roster(at), ["Alex", "Sam"], at.ssh);
      assert.equal((await authorized(at)).includes(bodyOf(JO_KEY)), false, at.ssh);
      assert.equal((await authorized(at)).includes(bodyOf(SAM_KEY)), true, at.ssh);
    }
    const removed = JSON.parse(await readFile(join(lab.rig.home, ".orbita-shared", "team.json"), "utf8")) as { self: string; removed: { name: string; unkeyed?: string[] }[] };
    assert.deepEqual(removed.removed.map((each) => each.name), ["Jo"]);
    assert.equal(removed.removed[0]?.unkeyed?.includes(removed.self) ?? false, false, "labbox deleted Jo's key itself: not 'no key found' there");
    ok(await sam.service.sync());
    for (const at of [gpu, lab]) assert.deepEqual(await roster(at), ["Alex", "Sam"], at.ssh);
  });

  test("抢输的人自己 team-put 到 labbox、在那里被移走：同一次里，labbox 上另一份码的输家（登记了、没起名）那一行钥也删掉", async () => {
    const { gpu, lab, computers, alex, teamId, code } = await setup();
    const second = ok(await alex.service.inviteCreate(teamId)).code;
    ok(await redeem(gpu, code, SAM_KEY));
    ok(await redeem(gpu, second, LEE_KEY));
    await new Promise((resolve) => setTimeout(resolve, 20));
    ok(await redeem(lab, code, JO_KEY));
    ok(await redeem(lab, second, KAI_KEY));
    const jo = await device(computers, JO_KEY, code);
    ok(await joinAt(lab, "Jo", jo));
    assert.deepEqual(await roster(lab), ["Alex", "Jo"]);

    const alexStored = (await alex.service.snapshot()).teams[0];
    assert.ok(alexStored?.me !== null && alexStored !== undefined);
    const gpuHelper = await ensureHelper(gpu.rig.exec, gpu.ssh);
    const fromGpu = await callHelper<{ closedInvites: unknown }>(gpu.rig.exec, gpu.ssh, gpuHelper, { cmd: "team-put", args: { identityId: alexStored.me, keys: [ALEX_KEY], team: alexStored.record } });
    const joStored = (await jo.service.snapshot()).teams[0];
    assert.ok(joStored?.me !== null && joStored !== undefined);
    const labHelper = await ensureHelper(lab.rig.exec, lab.ssh);
    await assert.rejects(
      callHelper(lab.rig.exec, lab.ssh, labHelper, { cmd: "team-put", args: { identityId: joStored.me, keys: [JO_KEY], team: joStored.record, closedInvites: fromGpu.closedInvites } }),
      (error: unknown) => error instanceof HelperCallError && error.code === "removed",
    );
    const keys = await authorized(lab);
    assert.equal(keys.includes(bodyOf(JO_KEY)), false);
    assert.equal(keys.includes(bodyOf(KAI_KEY)), false);
    assert.equal(keys.includes(bodyOf(ALEX_KEY)), true);
    assert.deepEqual(await roster(lab), ["Alex"]);
    assert.equal((await authorized(gpu)).includes(bodyOf(SAM_KEY)), true);
  });

  test("抢输的人自己的同步碰到一台知道更早那一次、又放他进去的电脑（这里直接把他的钥放进 gpubox）：那台照样把他移走、写下来，他这次加入被告知 used", async () => {
    const { gpu, lab, computers, alex, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    await new Promise((resolve) => setTimeout(resolve, 20));
    ok(await redeem(lab, code, JO_KEY));
    const jo = await device(computers, JO_KEY, null);
    const joService = jo.service;
    joService.attach({
      redeemTeamInvite: async (ssh) => {
        const result = await redeem(computers.find((each) => each.ssh === ssh), code, JO_KEY);
        await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), `${await authorized(gpu)}${JO_KEY}\n`);
        return result;
      },
    });
    const joResult = await joinAt(lab, "Jo", jo);
    assert.deepEqual([joResult.ok, joResult.ok ? null : joResult.failure], [false, "used"]);
    assert.equal((await jo.service.list()).teams.length, 0);
    assert.deepEqual(await roster(gpu), ["Alex"]);
    assert.equal((await authorized(gpu)).includes(bodyOf(JO_KEY)), false);
    ok(await alex.service.sync());
    for (const at of [gpu, lab]) {
      assert.deepEqual(await roster(at), ["Alex"], at.ssh);
      assert.equal((await authorized(at)).includes(bodyOf(JO_KEY)), false, at.ssh);
    }
  });

  test("抢输的人先登记、还没起名（不在名册里）：下一次同步把他在那台登记上的钥删掉；之后他再加入被告知 used", async () => {
    const { gpu, lab, computers, alex, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    await new Promise((resolve) => setTimeout(resolve, 20));
    ok(await redeem(lab, code, JO_KEY));
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), true);
    ok(await alex.service.sync());
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["tied"]);
    const jo = await device(computers, JO_KEY, code);
    const joResult = await joinAt(lab, "Jo", jo);
    assert.deepEqual([joResult.ok, joResult.ok ? null : joResult.failure], [false, "used"]);
    assert.deepEqual(await roster(lab), ["Alex"]);
  });

  test("抢输的人再拿码去问输掉的那台：被拒、回 taken，钥不会再装回去；赢的人去问不算第二次用", async () => {
    const { gpu, lab, alex, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    await new Promise((resolve) => setTimeout(resolve, 20));
    ok(await redeem(lab, code, JO_KEY));
    ok(await alex.service.sync());
    const again = await runInvite(lab, code, JO_KEY);
    assert.equal(takenByAnother(again), true);
    assert.deepEqual(redeemOutcome(again, Date.now() + 60_000, Date.now()).ok, false);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
    const before = (await invites(lab))[0]?.uses;
    assert.deepEqual(before?.map((use) => use.by), [SAM_KEY, JO_KEY]);
    const winner = await runInvite(lab, code, SAM_KEY);
    assert.equal(takenByAnother(winner), false);
    ok(redeemOutcome(winner, Date.now() + 60_000, Date.now()));
    assert.deepEqual((await invites(lab))[0]?.uses, before);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
  });

  test("刚登记上的钥被拒、哪儿都没有抢（权限、sshd 读的不是这份文件……）：照原来说连不上，不说用过了", async () => {
    const { gpu, computers, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    const keys = await authorized(gpu);
    await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), keys.split("\n").filter((line) => !line.includes(bodyOf(SAM_KEY))).join("\n"));
    const sam = await device(computers, SAM_KEY, code);
    const result = await joinAt(gpu, "Sam", sam);
    assert.deepEqual([result.ok, result.ok ? null : result.failure], [false, "offline"]);
  });

  test("赢的人在别处加入、又被管理员移出了团队：拿同一份码到还 tied 着的那台，钥不会装回去", async () => {
    const { gpu, lab, computers, alex, teamId, code } = await setup();
    lab.offline = true;
    ok(await redeem(gpu, code, SAM_KEY));
    const sam = await device(computers, SAM_KEY, code);
    ok(await joinAt(gpu, "Sam", sam));
    ok(await alex.service.sync());
    const samId = (await alex.service.list()).teams[0]?.members.find((member) => member.name === "Sam")?.id;
    assert.ok(samId !== undefined);
    ok(await alex.service.removeMember(teamId, samId));
    lab.offline = false;
    ok(await alex.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["tied"]);
    assert.equal((await redeem(lab, code, SAM_KEY)).ok, false);
    assert.equal((await authorized(lab)).includes(bodyOf(SAM_KEY)), false);
  });

  test("用码时那把钥本来就在（已经是成员）：抢输了也不把那个人移走", async () => {
    const { gpu, lab, alex, computers, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const own = await redeem(lab, code, ALEX_KEY);
    assert.deepEqual(own, { ok: true, added: false });
    const team = ok(await alex.service.sync()).teams;
    assert.deepEqual(names(team), ["Alex"]);
    for (const at of computers) assert.equal((await authorized(at)).includes(bodyOf(ALEX_KEY)), true);
  });

  test("撤回时两台都连不上、哪一台都没记下撤回：撤的人自己的 Orbita 记着，下一次同步带过去；另一份码不受影响", async () => {
    const { gpu, lab, alex, teamId, code } = await setup();
    const other = ok(await alex.service.inviteCreate(teamId));
    gpu.offline = true;
    lab.offline = true;
    const first = (await alex.service.snapshot()).teams[0]?.invites.find((each) => each.id !== other.invite.id);
    assert.ok(first !== undefined);
    ok(await alex.service.inviteWithdraw(teamId, first.id));
    gpu.offline = false;
    lab.offline = false;
    for (const at of [gpu, lab]) assert.deepEqual((await invites(at)).map((each) => each.state), ["open", "open"]);
    ok(await alex.service.sync());
    for (const at of [gpu, lab]) {
      assert.deepEqual((await invites(at)).map((each) => each.state), ["withdrawn", "open"], at.ssh);
      assert.equal((await authorized(at)).split("\n").filter((line) => line.startsWith("restrict,command=")).length, 1, at.ssh);
      assert.equal((await redeem(at, code, JO_KEY)).ok, false);
    }
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
    ok(await redeem(lab, other.code, JO_KEY));
  });

  test("一次同步里，后一台报来的事实也交回前一台（团队记录没变也交）：gpubox 撤回时连不上，Sam 同步先到 gpubox、再到 labbox", async () => {
    const { gpu, lab, computers, alex, teamId, code } = await setup();
    const samCode = ok(await alex.service.inviteCreate(teamId)).code;
    ok(await redeem(gpu, samCode, SAM_KEY));
    const sam = await device(computers, SAM_KEY, samCode);
    ok(await joinAt(gpu, "Sam", sam));
    ok(await sam.service.sync());
    gpu.offline = true;
    const first = (await alex.service.snapshot()).teams[0]?.invites[0];
    assert.ok(first !== undefined);
    ok(await alex.service.inviteWithdraw(teamId, first.id));
    gpu.offline = false;
    assert.deepEqual((await invites(gpu)).map((each) => each.state), ["open", "used"]);
    ok(await sam.service.sync());
    assert.deepEqual((await invites(gpu)).map((each) => each.state), ["withdrawn", "used"]);
    assert.equal((await redeem(gpu, code, JO_KEY)).ok, false);
  });

  test("撤回由别的成员的同步带过去：gpubox 上撤了，Sam 的 Orbita 下一次同步，labbox 也撤了；登记命令说 withdrawn", async () => {
    const { gpu, lab, computers, alex, teamId, code } = await setup();
    const samCode = ok(await alex.service.inviteCreate(teamId)).code;
    ok(await redeem(gpu, samCode, SAM_KEY));
    const sam = await device(computers, SAM_KEY, samCode);
    ok(await joinAt(gpu, "Sam", sam));
    lab.offline = true;
    const first = (await alex.service.snapshot()).teams[0]?.invites[0];
    assert.ok(first !== undefined);
    ok(await alex.service.inviteWithdraw(teamId, first.id));
    lab.offline = false;
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["open", "used"]);
    ok(await sam.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["withdrawn", "used"]);
    assert.equal((await redeem(lab, code, JO_KEY)).ok, false);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
  });

  test("撤回一份已经被别处关上（tied）的码：照样撤回、那一行删掉，用了码的人也不能再拿它登记", async () => {
    const { gpu, lab, alex, teamId, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    ok(await alex.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["tied"]);
    const first = (await alex.service.snapshot()).teams[0]?.invites[0];
    assert.ok(first !== undefined);
    ok(await alex.service.inviteWithdraw(teamId, first.id));
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["withdrawn"]);
    assert.equal((await authorized(lab)).includes("restrict,command="), false);
    assert.equal((await redeem(lab, code, SAM_KEY)).ok, false);
  });

  test("到期：被别处关上（tied）的那一份到了期照样记成 expired、那一行删掉", async () => {
    const { gpu, lab, alex, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    ok(await alex.service.sync());
    const file = JSON.parse(await readFile(join(lab.rig.home, ".orbita-shared", "invites.json"), "utf8")) as { invites: Record<string, unknown>[] };
    for (const entry of file.invites) entry["expiresAt"] = Date.now() - 1000;
    await writeFile(join(lab.rig.home, ".orbita-shared", "invites.json"), JSON.stringify(file), { mode: 0o600 });
    const late = await redeem(lab, code, SAM_KEY);
    assert.deepEqual([late.ok, late.ok ? null : late.failure], [false, "expired"]);
    ok(await alex.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["expired"]);
    assert.equal((await authorized(lab)).includes("restrict,command="), false);
  });
});

describe("团队的邀请码：读不出的文件", { skip: POSIX_ONLY }, () => {
  test("labbox 的 invites.json 坏了：这台这一次不收不报事实、文件原样；团队同步照常（移除照样生效），坏文件在的时候谁也登记不了", async () => {
    const { gpu, lab, computers, alex, teamId, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    const sam = await device(computers, SAM_KEY, code);
    lab.offline = true;
    ok(await joinAt(gpu, "Sam", sam));
    lab.offline = false;
    const path = join(lab.rig.home, ".orbita-shared", "invites.json");
    await writeFile(path, "{not json", { mode: 0o600 });
    ok(await alex.service.sync());
    assert.equal(await readFile(path, "utf8"), "{not json");
    assert.deepEqual(await roster(lab), ["Alex", "Sam"]);
    const samId = (await alex.service.list()).teams[0]?.members.find((member) => member.name === "Sam")?.id;
    assert.ok(samId !== undefined);
    ok(await alex.service.removeMember(teamId, samId));
    assert.deepEqual(await roster(lab), ["Alex"]);
    assert.equal((await authorized(lab)).includes(bodyOf(SAM_KEY)), false);
    const jo = await redeem(lab, code, JO_KEY);
    assert.equal(jo.ok, false);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
    assert.equal(await readFile(path, "utf8"), "{not json");
  });

  test("本机的团队缓存读不出：同步失败、什么都不写，记着的事实不丢；读得出了再同步照样把 labbox 关上", async () => {
    const { gpu, lab, computers, alex, code } = await setup();
    lab.offline = true;
    ok(await redeem(gpu, code, SAM_KEY));
    ok(await joinAt(gpu, "Sam", await device(computers, SAM_KEY, code)));
    ok(await alex.service.sync());
    gpu.offline = true;
    lab.offline = false;
    const before = await readFile(alex.storePath, "utf8");
    assert.equal(before.includes("closedInvites"), true);
    await chmod(alex.storePath, 0o000);
    try {
      await assert.rejects(alex.service.sync());
    } finally {
      await chmod(alex.storePath, 0o600);
    }
    assert.equal(await readFile(alex.storePath, "utf8"), before);
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["open"]);
    ok(await alex.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["tied"]);
  });
});

describe("团队的邀请码：新老混着", { skip: POSIX_ONLY }, () => {
  test("抢输的人的钥被删了，可那台的登记命令是老的（只说 used、不带 taken）：不当作证据，加入照原来说连不上", async () => {
    const { gpu, lab, computers, alex, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    await new Promise((resolve) => setTimeout(resolve, 20));
    ok(await redeem(lab, code, JO_KEY));
    ok(await alex.service.sync());
    await writeFile(join(lab.rig.home, ".orbita-shared", "bin", "invite-enrol.py"), oldHelperSource(), { mode: 0o600 });
    const jo = await device(computers, JO_KEY, code);
    const joResult = await joinAt(lab, "Jo", jo);
    assert.deepEqual([joResult.ok, joResult.ok ? null : joResult.failure], [false, "offline"]);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
  });

  test("labbox 上是老助手：同步照常（它不认 closedInvites），那一台的码照旧各自一次；gpubox 照样全队一次", async () => {
    const { gpu, lab, computers, alex, code } = await setup({ lab: true });
    lab.offline = true;
    ok(await redeem(gpu, code, SAM_KEY));
    const sam = await device(computers, SAM_KEY, code);
    ok(await joinAt(gpu, "Sam", sam));
    lab.offline = false;
    assert.deepEqual(names(ok(await alex.service.sync()).teams), ["Alex", "Sam"]);
    assert.equal((await authorized(lab)).includes(bodyOf(SAM_KEY)), true);
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["open"]);
    ok(await redeem(lab, code, JO_KEY));
    assert.equal((await redeem(gpu, code, JO_KEY)).ok, false);
  });

  test("老助手碰到 tied 的记录：整条丢掉、那一行删掉（只会更严）；老的登记命令对它说 not-found → 没到期就是 used", async () => {
    const { gpu, lab, alex, code } = await setup();
    ok(await redeem(gpu, code, SAM_KEY));
    ok(await alex.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["tied"]);
    await writeFile(join(lab.rig.home, ".orbita-shared", "bin", "invite-enrol.py"), oldHelperSource(), { mode: 0o600 });
    const jo = await redeem(lab, code, JO_KEY);
    assert.deepEqual([jo.ok, jo.ok ? null : jo.failure], [false, "used"]);
    assert.equal((await authorized(lab)).includes(bodyOf(JO_KEY)), false);
    assert.equal((await authorized(lab)).includes("restrict,command="), false);
  });

  test("老客户端（team-put 不带 closedInvites、回的也不读）对新助手：同步照常；只有老客户端时，没走到的那台照旧各自一次，新客户端一同步就关上", async () => {
    const { gpu, lab, computers, alex, teamId, code } = await setup({ alex: true });
    ok(await redeem(gpu, code, SAM_KEY));
    const sam = await device(computers, SAM_KEY, code);
    ok(await joinAt(gpu, "Sam", sam));
    const second = ok(await alex.service.inviteCreate(teamId)).code;
    lab.offline = true;
    ok(await redeem(gpu, second, JO_KEY));
    const jo = await device(computers, JO_KEY, second, true);
    ok(await joinAt(gpu, "Jo", jo));
    lab.offline = false;
    assert.deepEqual(names(ok(await alex.service.sync()).teams), ["Alex", "Jo", "Sam"]);
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["used", "open"]);
    ok(await sam.service.sync());
    assert.deepEqual((await invites(lab)).map((each) => each.state), ["used", "tied"]);
    assert.equal((await redeem(lab, second, ed25519(4))).ok, false);
  });
});

describe("团队的邀请码：再问一次的回答", () => {
  test("老助手对用过了的那一份只回 used（不带 taken）：不算别人先用了的证据；新助手的 taken 才算", () => {
    const reply = (error: Record<string, unknown>): LocalRunResult => ({ code: 1, stdout: `${JSON.stringify({ ok: false, error })}\n`, stderr: "", timedOut: false, spawnError: null });
    assert.equal(takenByAnother(reply({ code: "used", message: "this invitation has been used" })), false);
    assert.equal(takenByAnother(reply({ code: "not-found", message: "no such invitation" })), false);
    assert.equal(takenByAnother(reply({ code: "used", message: "this invitation has been used by someone else", taken: true })), true);
    assert.equal(takenByAnother({ code: 255, stdout: "", stderr: "Permission denied (publickey).", timedOut: false, spawnError: null }), false);
  });
});
