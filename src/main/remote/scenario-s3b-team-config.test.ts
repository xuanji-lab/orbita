/**
 * 验收矩阵 S3b：本机 remote.json 读不出来时加入团队、往团队里加电脑。
 * 正常 → 弄坏 → 第一次 → 什么都不改再来一次 → 移走或修好 → 照常做成。坏着的时候在发给那台电脑之前就拒、一次 ssh 都没有、原件一个字节不动，
 * 拒的那一句（中英）点出 remote.json。几台「电脑」是 test-rig 的临时家目录（真的助手），「设备」各有自己的 remote.json 与公钥。
 */
import { after, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadRemoteConfig, saveRemoteConfig } from "./config.ts";
import type { SshExecRequest, SshExecResult, SshExecutor } from "./ssh-exec.ts";
import { TeamService } from "./team-service.ts";
import { POSIX_ONLY, makeTestRig, type TestRig } from "./test-rig.ts";
import { configUnreadableLines } from "./scenario-rig.test-util.ts";

const rigs: TestRig[] = [];
const dirs: string[] = [];
after(async () => {
  for (const rig of rigs) await rig.cleanup();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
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

interface Computer {
  rig: TestRig;
  ssh: string;
}

async function computer(ssh: string, keys: string[]): Promise<Computer> {
  const rig = await makeTestRig();
  rigs.push(rig);
  await mkdir(join(rig.home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(join(rig.home, ".ssh", "authorized_keys"), keys.map((key) => `${key}\n`).join(""), { mode: 0o600 });
  return { rig, ssh };
}

const authorized = (at: Computer): Promise<string> => readFile(join(at.rig.home, ".ssh", "authorized_keys"), "utf8").catch(() => "");

/** 公钥在那台的 authorized_keys 里才让进（同 sshd）；sent 记下每一次发给谁 */
function executor(computers: Computer[], key: string, sent: string[]): SshExecutor {
  return async (request: SshExecRequest): Promise<SshExecResult> => {
    sent.push(request.target);
    const at = computers.find((each) => each.ssh === request.target);
    if (at === undefined) return { code: 255, stdout: "", stderr: `ssh: connect to host ${request.target} port 22: Connection timed out`, timedOut: false, spawnError: null };
    if (!(await authorized(at)).includes(key.split(" ")[1] ?? "?")) return { code: 255, stdout: "", stderr: "Permission denied (publickey).", timedOut: false, spawnError: null };
    return at.rig.exec(request);
  };
}

interface Device {
  service: TeamService;
  configPath: string;
  sent: string[];
}

async function device(computers: Computer[], key: string, extra: Partial<ConstructorParameters<typeof TeamService>[0]> = {}): Promise<Device> {
  const dir = await mkdtemp(join(realpathSync(tmpdir()), "orbita-s3b-device-"));
  dirs.push(dir);
  const configPath = join(dir, "remote.json");
  await saveRemoteConfig(configPath, { hosts: [], links: [] });
  const sent: string[] = [];
  const service = new TeamService({ configPath, exec: executor(computers, key, sent), storePath: join(dirname(configPath), "remote-teams.json"), localKeys: async () => [key], ...extra });
  return { service, configPath, sent };
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

async function refusedLineNamesConfig(what: string): Promise<void> {
  const lines = await configUnreadableLines(true);
  for (const line of [lines.en, lines.zh]) assert.match(line, /remote\.json/, `${what}: the refusal line names remote.json: ${line}`);
}

describe("S3b · remote.json 读不出来：加入团队、加电脑", { skip: POSIX_ONLY }, () => {
  test("S3b · 加入团队 · 第一次、第二次都在发出去之前拒（config-damaged）、原件不动 · 移走之后同一份邀请照常加入", async () => {
    const gpu = await computer("orbita-t1@gpubox", [ALEX_KEY]);
    const computers = [gpu];
    const alex = await device(computers, ALEX_KEY);
    const created = ok(await alex.service.create("Lab team", "Alex"));
    ok(await alex.service.addComputer(created.teamId, { name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }));
    ok(await alex.service.inviteCreate(created.teamId));
    await writeFile(join(gpu.rig.home, ".ssh", "authorized_keys"), `${await authorized(gpu)}${SAM_KEY}\n`);
    const sam = await device(computers, SAM_KEY, {
      redeemTeamInvite: async (ssh) => {
        const at = computers.find((each) => each.ssh === ssh);
        if (at === undefined) return { ok: false, failure: "offline", detail: "timeout" };
        return { ok: true, added: false };
      },
    });
    const spoiled = '{"hosts": [{"id": "h-gpubox", 写坏';
    await writeFile(sam.configPath, spoiled);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      for (const call of ["call 1", "call 2"]) {
        const refused = await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam");
        assert.equal(refused.ok ? null : refused.failure, "config-damaged", `${call}: ${JSON.stringify(refused)}`);
        assert.deepEqual(sam.sent, [], `${call}: nothing was sent to the linked computer`);
        assert.equal(await readFile(sam.configPath, "utf8"), spoiled, `${call}: remote.json is left byte for byte`);
        await refusedLineNamesConfig(call);
      }
      await rename(sam.configPath, `${sam.configPath}.aside`);
      const joined = ok(await sam.service.join({ name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }, "Sam"));
      assert.ok(joined.teams.teams.some((team) => team.id === created.teamId), "joined the same team once the file is moved away");
      assert.equal((await loadRemoteConfig(sam.configPath))?.hosts.length, 1, "the computer is recorded in a fresh remote.json");
    } finally {
      warned.mock.restore();
    }
  });

  test("S3b · 往团队里加电脑 · 第一次、第二次都在发出去之前拒（一条关联坏了）、原件不动 · 修好之后加得进去、原有的关联都在", async () => {
    const gpu = await computer("orbita-t1@gpubox", [ALEX_KEY]);
    const third = await computer("orbita-t1@thirdbox", [ALEX_KEY]);
    const computers = [gpu, third];
    const alex = await device(computers, ALEX_KEY);
    const created = ok(await alex.service.create("Lab team", "Alex"));
    ok(await alex.service.addComputer(created.teamId, { name: "gpubox", ssh: gpu.ssh, claudeConfigDir: null }));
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
    alex.sent.length = 0;
    const warned = mock.method(console, "warn", () => undefined);
    try {
      for (const call of ["call 1", "call 2"]) {
        const refused = await alex.service.addComputer(created.teamId, { name: "thirdbox", ssh: third.ssh, claudeConfigDir: null });
        assert.equal(refused.ok ? null : refused.failure, "config-damaged", `${call}: ${JSON.stringify(refused)}`);
        assert.deepEqual(alex.sent, [], `${call}: nothing was sent to the linked computer`);
        assert.equal(await readFile(alex.configPath, "utf8"), spoiled, `${call}: remote.json is left byte for byte`);
        await refusedLineNamesConfig(call);
      }
      await writeFile(alex.configPath, good);
      ok(await alex.service.addComputer(created.teamId, { name: "thirdbox", ssh: third.ssh, claudeConfigDir: null }));
      const after = await loadRemoteConfig(alex.configPath);
      assert.equal(after?.hosts.length, 2);
      assert.deepEqual(after?.links.map((each) => each.linkId), [link.linkId], "the existing link is still there");
    } finally {
      warned.mock.restore();
    }
  });
});

/** 不用助手的那一半（Windows 也跑）：坏着的时候根本没有一次发出去，所以执行器只记账、从不应答。加电脑要先有团队（建团队经助手），只在上面那组里走 */
describe("S3b · remote.json 读不出来：拒在发出去之前（不经助手）", () => {
  async function bare(): Promise<Device> {
    const dir = await mkdtemp(join(realpathSync(tmpdir()), "orbita-s3b-bare-"));
    dirs.push(dir);
    const configPath = join(dir, "remote.json");
    const sent: string[] = [];
    const exec: SshExecutor = async (request) => {
      sent.push(request.target);
      return { code: 255, stdout: "", stderr: `ssh: connect to host ${request.target} port 22: Connection timed out`, timedOut: false, spawnError: null };
    };
    const service = new TeamService({ configPath, exec, storePath: join(dir, "remote-teams.json"), localKeys: async () => [SAM_KEY] });
    return { service, configPath, sent };
  }

  test("S3b · 加入团队 · remote.json 写坏了：两次都 config-damaged、一次都没发、原件不动，拒的那一句点出 remote.json", async () => {
    const sam = await bare();
    const spoiled = '{"hosts": [{"id": "h-gpubox", 写坏';
    await writeFile(sam.configPath, spoiled);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      for (const call of ["call 1", "call 2"]) {
        const joined = await sam.service.join({ name: "gpubox", ssh: "orbita-t1@gpubox", claudeConfigDir: null }, "Sam");
        assert.equal(joined.ok ? null : joined.failure, "config-damaged", `join ${call}: ${JSON.stringify(joined)}`);
        assert.deepEqual(sam.sent, [], `${call}: nothing was sent`);
        assert.equal(await readFile(sam.configPath, "utf8"), spoiled, `${call}: remote.json is left byte for byte`);
        await refusedLineNamesConfig(call);
      }
    } finally {
      warned.mock.restore();
    }
  });
});
