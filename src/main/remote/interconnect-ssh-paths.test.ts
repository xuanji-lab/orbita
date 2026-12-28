/**
 * 互联关着：主进程里每一条起 ssh 的路都在起进程之前停下，回「互联关着」，不只是注入了 gateExecutor 的那几样。
 * PATH 换成一个空目录：哪一条没挡住，spawn 会回 ENOENT 而不是「互联关着」，测试就失败，也连不到任何主机。
 */
import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostKeyService } from "./host-key.ts";
import { ALWAYS_ON, createInterconnectSwitch, gateAllSsh, INTERCONNECT_OFF_DETAIL, type InterconnectSwitchControl } from "./interconnect-switch.ts";
import { askTakenWithKey, redeemWithKey } from "./invite-redeem.ts";
import { createLineCheckDuplexer, testLine } from "./line-check.ts";
import { runLocal, runLocalWithInput, type LocalRunner, type LocalRunResult } from "./local-run.ts";
import { RouteService } from "./route.ts";
import { createSystemSshExecutor, createSystemSshStreamer, type SshStreamExit } from "./ssh-exec.ts";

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
