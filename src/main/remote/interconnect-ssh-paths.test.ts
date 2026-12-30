/**
 * 互联关着：主进程里每一条起 ssh 的路都在起进程之前停下，回「互联关着」，不只是注入了 gateExecutor 的那几样。
 * PATH 换成一个空目录：哪一条没挡住，spawn 会回 ENOENT 而不是「互联关着」，测试就失败，也连不到任何主机。
 */
import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeRemoteConfig, type RemoteHostConfig } from "./config.ts";
import { HostKeyService, trustRecordedHost } from "./host-key.ts";
import { ALWAYS_ON, createInterconnectSwitch, gateAllSsh, gateExecutor, INTERCONNECT_OFF_DETAIL, type InterconnectSwitchControl } from "./interconnect-switch.ts";
import { askTakenWithKey, redeemWithKey } from "./invite-redeem.ts";
import { createLineCheckDuplexer, testLine } from "./line-check.ts";
import { runLocal, runLocalWithInput, type LocalRunner, type LocalRunResult } from "./local-run.ts";
import { RouteService } from "./route.ts";
import { createSystemSshExecutor, createSystemSshStreamer, type SshExecutor, type SshStreamExit } from "./ssh-exec.ts";
import { TeamService } from "./team-service.ts";
import { localTeamRecord, serializeTeamStore, stamp } from "./team-store.ts";

let root = "";
let savedPath: string | undefined;
let gate: InterconnectSwitchControl;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-ssh-paths-"));
  await mkdir(join(root, "empty-path"));
  savedPath = process.env["PATH"];
  process.env["PATH"] = join(root, "empty-path");
});

after(async () => {
  if (savedPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = savedPath;
  gateAllSsh(ALWAYS_ON);
  await rm(root, { recursive: true, force: true });
});

afterEach(() => gateAllSsh(ALWAYS_ON));

function off(): InterconnectSwitchControl {
  gate = createInterconnectSwitch(false);
  gateAllSsh(gate);
  return gate;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(ok: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function exitOf(start: (onExit: (exit: SshStreamExit) => void) => void): Promise<SshStreamExit> {
  return new Promise((resolve) => start(resolve));
}

/** 合法的一行 ed25519 公钥（不靠 ssh-keygen） */
function hostKeyLine(fill: number): string {
  const type = Buffer.from("ssh-ed25519");
  const key = Buffer.alloc(32, fill);
  const length = (n: number): Buffer => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(n);
    return out;
  };
  return `ssh-ed25519 ${Buffer.concat([length(type.length), type, length(key.length), key]).toString("base64")}`;
}

const TARGET = { ssh: "dev@gpubox", host: "gpubox", kind: "direct" as const };

describe("关着：每一个起 ssh 的地方都停在起进程之前", () => {
  test("两个本机 runner：ssh 一律不起、回「互联关着」；ssh-keygen 之类照跑；开着照起（这里起不来是 ENOENT）", async () => {
    const control = off();
    assert.equal((await runLocal("ssh", ["-G", "--", "dev@gpubox"], 5_000)).spawnError, INTERCONNECT_OFF_DETAIL);
    assert.equal((await runLocalWithInput("ssh", ["--", "dev@gpubox", "true"], "key\n", 5_000)).spawnError, INTERCONNECT_OFF_DETAIL);
    assert.equal((await runLocal(join("C:", "Windows", "System32", "OpenSSH", "ssh.exe"), ["-V"], 5_000)).spawnError, INTERCONNECT_OFF_DETAIL);
    const keygen = await runLocal("ssh-keygen", ["-l", "-f", join(root, "none.pub")], 5_000);
    assert.notEqual(keygen.spawnError, INTERCONNECT_OFF_DETAIL);
    control.set(true);
    const ran = await runLocal("ssh", ["-G", "--", "dev@gpubox"], 5_000);
    assert.notEqual(ran.spawnError, null);
    assert.notEqual(ran.spawnError, INTERCONNECT_OFF_DETAIL);
  });

  test("没注入开关的 ssh 执行器、长连接、线路体检的双工连接：一样停下", async () => {
    off();
    const exec = createSystemSshExecutor({ controlDir: null });
    assert.equal((await exec({ target: "dev@gpubox", command: "true", timeoutMs: 5_000 })).spawnError, INTERCONNECT_OFF_DETAIL);
    const streamer = createSystemSshStreamer({ controlDir: null });
    const streamed = await exitOf((onExit) => streamer({ target: "dev@gpubox", command: "tail -f x", onLine: () => undefined, onExit }));
    assert.equal(streamed.spawnError, INTERCONNECT_OFF_DETAIL);
    const duplex = createLineCheckDuplexer({ controlDir: null });
    const checked = await exitOf((onExit) => duplex({ target: "dev@gpubox", command: "cat", onLine: () => undefined, onExit }));
    assert.equal(checked.spawnError, INTERCONNECT_OFF_DETAIL);
  });

  test("主机密钥：读配置、读出示的钥、看本机记着的、第一次连读钥，都不起 ssh", async () => {
    off();
    const keys = new HostKeyService({ home: join(root, "home"), tempRoot: root });
    const scanned = await keys.scan("dev@gpubox");
    assert.equal(scanned.ok, false);
    if (!scanned.ok) assert.equal(scanned.detail, INTERCONNECT_OFF_DETAIL);
    const offered = await keys.offered("dev@gpubox");
    assert.equal(offered.ok, false);
    if (!offered.ok) assert.equal(offered.detail, INTERCONNECT_OFF_DETAIL);
    assert.deepEqual(await keys.recorded("dev@gpubox", ["SHA256:x"]), { kind: "unknown", detail: INTERCONNECT_OFF_DETAIL });
  });

  test("邀请码登记与「码被别人先用了吗」、线路测试、问登录方式：都不起 ssh", async () => {
    off();
    const redeemed = await redeemWithKey({ run: runLocalWithInput }, "dev@gpubox", join(root, "invite-key"), hostKeyLine(1), Date.now() + 60_000);
    assert.deepEqual(redeemed, { ok: false, failure: "failed", detail: INTERCONNECT_OFF_DETAIL });
    assert.equal(await askTakenWithKey({ run: runLocalWithInput }, "dev@gpubox", join(root, "invite-key"), hostKeyLine(1)), false);
    assert.deepEqual(await testLine(runLocal, TARGET), { ok: false, reason: "unknown", detail: INTERCONNECT_OFF_DETAIL });
    const route = new RouteService({
      computer: () => Promise.resolve(null),
      fingerprints: () => Promise.resolve([]),
      saveRelay: () => Promise.resolve({ ok: false, failure: "offline", detail: "unused" }),
      offered: () => Promise.resolve({ ok: false, reason: "unknown", detail: "unused" }),
      run: runLocal,
      draftsPath: join(root, "drafts.json"),
      installTunnel: () => Promise.resolve({ ok: false, failure: "offline", detail: "unused" }),
      loopbackAuth: () => Promise.resolve({ ok: false, detail: "unused" }),
    });
    assert.deepEqual(await route.authMethodsAt("dev@gpubox"), { state: "unknown", detail: INTERCONNECT_OFF_DETAIL });
  });

  test("开着时读出、等人确认的主机密钥：确认之前关了，不写进 known_hosts；开着确认照写", async () => {
    const home = join(root, "trust-home");
    await mkdir(home, { recursive: true });
    const knownHosts = join(home, "known_hosts");
    const config = `userknownhostsfile ${knownHosts}\nglobalknownhostsfile none\nhashknownhosts no\n`;
    let present = hostKeyLine(7);
    const fake: LocalRunner = async (file, args, timeoutMs): Promise<LocalRunResult> => {
      if (file === "ssh" && args[0] === "-G") return { code: 0, stdout: config, stderr: "", timedOut: false, spawnError: null };
      if (file === "ssh") {
        const option = args.find((arg) => arg.startsWith("UserKnownHostsFile=")) ?? "";
        const path = option.slice("UserKnownHostsFile=".length).replace(/^"|"$/g, "").replaceAll("%%", "%");
        await writeFile(path, `gpubox ${present}\n`, { flag: "a" });
        return { code: 255, stdout: "", stderr: "dev@gpubox: Permission denied (publickey).", timedOut: false, spawnError: null };
      }
      return runLocal(file, args, timeoutMs);
    };
    const control = createInterconnectSwitch(true);
    gateAllSsh(control);
    const keys = new HostKeyService({ home, tempRoot: root, run: fake });
    const scanned = await keys.scan("dev@gpubox");
    assert.equal(scanned.ok, true, scanned.ok ? "" : scanned.detail);
    if (!scanned.ok) return;
    control.set(false);
    assert.deepEqual(await keys.trust(scanned.key.token), { ok: false, failure: "failed", detail: INTERCONNECT_OFF_DETAIL });
    await assert.rejects(stat(knownHosts));
    control.set(true);
    present = hostKeyLine(8);
    const again = await keys.scan("dev@gpubox");
    assert.equal(again.ok, true);
    if (!again.ok) return;
    assert.equal((await keys.trust(again.key.token)).ok, true);
    assert.match(await readFile(knownHosts, "utf8"), /^gpubox ssh-ed25519 /);
  });
});

const ME = "ab".repeat(16);
const WRITER = "pc-0123456789ab";
const HOSTS: RemoteHostConfig[] = [
  { id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } },
  { id: "cloud-b", name: "labbox", ssh: "dev@labbox", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } },
];

/** 一个团队、两台电脑（都记着主机指纹，所以同步前要核主机密钥） */
async function teamOfTwo(name: string): Promise<{ configPath: string; teamsPath: string; home: string }> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  const configPath = join(dir, "remote.json");
  await writeFile(configPath, serializeRemoteConfig({ hosts: HOSTS, links: [] }));
  const record = localTeamRecord({ name: "实验室", me: { id: ME, name: "Alex" }, keys: [], writer: WRITER, now: 1, id: "tm-0123456789abcdef" });
  record["computers"] = HOSTS.map((host, index) => ({
    id: `pc-${String(index).repeat(12)}`,
    name: stamp(host.name, WRITER, 5 + index * 3, 1),
    addresses: stamp([host.ssh], WRITER, 6 + index * 3, 1),
    fingerprints: stamp(["SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"], WRITER, 7 + index * 3, 1),
  }));
  const teamsPath = join(dir, "remote-teams.json");
  await writeFile(
    teamsPath,
    serializeTeamStore({ teams: [{ record, me: ME, hosts: { "pc-000000000000": "cloud-a", "pc-111111111111": "cloud-b" }, seenAt: 1, writer: WRITER, invites: [] }] }),
  );
  return { configPath, teamsPath, home: join(dir, "home") };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

describe("关之前就在飞的：关了之后走到的下一步也不起 ssh，被开关截断不算连不上", () => {
  test("团队同步：第一台的回答还没回来就关了——第二台不核主机密钥、不连；谁都没记成连不上；不广播、团队的账不动", async () => {
    const { configPath, teamsPath, home } = await teamOfTwo("in-flight-team");
    const control = createInterconnectSwitch(true);
    gateAllSsh(control);
    const before = await readFile(teamsPath, "utf8");
    const hold = deferred();
    let calls = 0;
    let callsAfterOff = 0;
    const inner: SshExecutor = async () => {
      calls += 1;
      if (!control.on()) callsAfterOff += 1;
      if (calls === 1) await hold.promise;
      return { code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null };
    };
    const ran: { file: string; spawnError: string | null; on: boolean }[] = [];
    const spy: LocalRunner = async (file, args, timeoutMs) => {
      const on = control.on();
      const result = await runLocal(file, args, timeoutMs);
      ran.push({ file, spawnError: result.spawnError, on });
      return result;
    };
    const hostKeys = new HostKeyService({ home, tempRoot: root, run: spy });
    let broadcasts = 0;
    const team = new TeamService({
      configPath,
      exec: gateExecutor(control, inner),
      storePath: teamsPath,
      interconnect: control,
      localKeys: () => Promise.resolve([]),
      onChanged: () => {
        broadcasts += 1;
      },
    });
    team.attach({ trustHost: trustRecordedHost(hostKeys) });
    const syncing = team.sync();
    await waitFor(() => calls === 1, "第一台的那一问发出去");
    const ranBeforeOff = ran.length;
    control.set(false);
    hold.resolve();
    assert.equal((await syncing).ok, true);
    assert.equal(callsAfterOff, 0, "关了之后没有再连任何一台");
    assert.deepEqual(
      ran.slice(ranBeforeOff).filter((each) => each.file === "ssh" && each.spawnError !== INTERCONNECT_OFF_DETAIL),
      [],
      "关了之后的主机密钥核对没起 ssh",
    );
    assert.equal(broadcasts, 0);
    assert.equal(await readFile(teamsPath, "utf8"), before);
    const contacts = (await team.list()).teams.flatMap((each) => each.computers.map((computer) => computer.contact.state));
    assert.deepEqual(contacts, ["unknown", "unknown"], "被开关截断的那一问不算连不上");
  });

  test("团队：关着那段之后开回来，马上同步一轮，不等下一个排期（5 分钟）", async () => {
    const { configPath, teamsPath } = await teamOfTwo("back-on");
    const control = createInterconnectSwitch(true);
    gateAllSsh(control);
    let calls = 0;
    const team = new TeamService({
      configPath,
      exec: gateExecutor(control, async () => {
        calls += 1;
        return { code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null };
      }),
      storePath: teamsPath,
      interconnect: control,
      localKeys: () => Promise.resolve([]),
    });
    const stop = team.startSchedule(10, 600_000);
    try {
      await waitFor(() => calls >= 2, "首轮同步");
      await sleep(100);
      control.set(false);
      const seen = calls;
      await sleep(100);
      assert.equal(calls, seen);
      control.set(true);
      await waitFor(() => calls > seen, "开回来马上同步", 3_000);
    } finally {
      await stop();
    }
  });
});
