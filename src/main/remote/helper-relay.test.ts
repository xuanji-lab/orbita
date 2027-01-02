import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { relayTunnelUnit } from "../../shared/remote-relay.ts";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { POSIX_ONLY, makeTestRig, type TestRig } from "./test-rig.ts";
import { pythonNotLinux } from "../../shared/test-env.test-util.ts";

/** 常驻转发只在 Linux 上装：别处助手照实回 not-linux，下面这几条看的是 Linux 上的样子 */
const LINUX_ONLY = POSIX_ONLY || pythonNotLinux();

/**
 * PATH 里只有这一个目录：python3、sh 与上传助手要用的几个命令是真的，ssh-keygen / systemctl / loginctl / journalctl 是记账的替身。
 * 这台机器自己的 systemctl、ssh-keygen 在 /usr/bin 里，测试绝不能找到它们
 */
interface Bench {
  rig: TestRig;
  home: string;
  bin: string;
  state: string;
  helperPath: string;
}

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const RELAY = { host: "relay.example.net", port: 2222, account: "tunnel" };
const UNIT = ".config/systemd/user/orbita-relay.service";
const SECRET = "FAKE-PRIVATE-KEY-BYTES-DO-NOT-LEAK";

const roots: string[] = [];
let bench: Bench | null = null;

const FAKE_PREAMBLE = `#!/usr/bin/python3
import json, os, sys
state = os.environ["FAKE_STATE"]
def note(name):
    with open(os.path.join(state, "calls.jsonl"), "a") as handle:
        handle.write(json.dumps([name] + sys.argv[1:]) + "\\n")
def read(name, default=""):
    try:
        with open(os.path.join(state, name)) as handle:
            return handle.read()
    except OSError:
        return default
def write(name, text):
    with open(os.path.join(state, name), "w") as handle:
        handle.write(text)
def gone(name):
    try:
        os.unlink(os.path.join(state, name))
    except OSError:
        pass
`;

const FAKE_SYSTEMCTL = `${FAKE_PREAMBLE}
note("systemctl")
args = sys.argv[1:]
assert args[0] == "--user", args
verb = args[1]
if verb == "show-environment":
    if os.path.exists(os.path.join(state, "no-user-manager")):
        sys.stderr.write("Failed to connect to bus: No medium found\\n")
        sys.exit(1)
    print("HOME=" + os.environ.get("HOME", ""))
elif verb == "is-enabled":
    print("enabled" if read("enabled") == "yes" else "disabled")
    sys.exit(0 if read("enabled") == "yes" else 1)
elif verb == "enable":
    write("enabled", "yes")
elif verb == "disable":
    write("enabled", "no")
    if "--now" in args:
        write("service", "inactive")
elif verb in ("start", "restart"):
    write("service", read("outcome", "running"))
elif verb == "show":
    service = read("service", "inactive")
    active, sub = {"running": ("active", "running"), "failing": ("activating", "auto-restart"), "inactive": ("inactive", "dead")}[service]
    print("ActiveState=" + active)
    print("SubState=" + sub)
    print("ExecMainStartTimestampMonotonic=0")
`;

const FAKE_LOGINCTL = `${FAKE_PREAMBLE}
note("loginctl")
if sys.argv[1] == "show-user":
    print(read("linger", "no"))
elif sys.argv[1] == "enable-linger":
    write("linger", "yes")
`;

const FAKE_JOURNALCTL = `${FAKE_PREAMBLE}
note("journalctl")
sys.stdout.write(read("journal"))
`;

/** 公钥那一半是合格的 ed25519（32 字节），私钥那个文件里只有一句记号 */
const FAKE_KEYGEN = `${FAKE_PREAMBLE}
import base64
note("ssh-keygen")
def public_line(seed):
    def field(data):
        return len(data).to_bytes(4, "big") + data
    blob = field(b"ssh-ed25519") + field(bytes([seed]) * 32)
    return "ssh-ed25519 " + base64.b64encode(blob).decode("ascii")
args = sys.argv[1:]
if "-y" in args:
    print(public_line(7) + " derived")
    sys.exit(0)
path = args[args.index("-f") + 1]
if os.path.exists(path):
    sys.stderr.write(path + " already exists.\\nOverwrite (y/n)? ")
    sys.exit(1)
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
os.write(fd, b"-----BEGIN OPENSSH PRIVATE KEY-----\\n${SECRET}\\n-----END OPENSSH PRIVATE KEY-----\\n")
os.close(fd)
with open(path + ".pub", "w") as handle:
    handle.write(public_line(int(read("seed", "3"))) + " " + args[args.index("-C") + 1] + "\\n")
`;

/** 问本机 sshd 的那一次：记下参数，照 state 里写好的退出码与原话回 */
const FAKE_SSH = `${FAKE_PREAMBLE}
note("ssh")
sys.stderr.write(read("ssh-stderr", "me@localhost: Permission denied (publickey).\\n"))
sys.exit(int(read("ssh-exit", "255")))
`;

async function makeBench(fakes: { systemctl?: boolean; ssh?: boolean } = {}): Promise<Bench> {
  const root = await mkdtemp(join(tmpdir(), "orbita-relay-bench-"));
  roots.push(root);
  const bin = join(root, "bin");
  const state = join(root, "state");
  await mkdir(bin);
  await mkdir(state);
  for (const real of ["/usr/bin/python3", "/bin/sh", "/bin/mkdir", "/bin/cat", "/bin/mv"]) {
    await symlink(real, join(bin, real.split("/").at(-1) ?? ""));
  }
  const install = async (name: string, source: string): Promise<void> => {
    await writeFile(join(bin, name), source);
    await chmod(join(bin, name), 0o755);
  };
  await install("ssh-keygen", FAKE_KEYGEN);
  await install("loginctl", FAKE_LOGINCTL);
  await install("journalctl", FAKE_JOURNALCTL);
  if (fakes.systemctl !== false) await install("systemctl", FAKE_SYSTEMCTL);
  if (fakes.ssh !== false) await install("ssh", FAKE_SSH);
  const rig = await makeTestRig({ PATH: bin, FAKE_STATE: state });
  const helperPath = await ensureHelper(rig.exec, "local");
  return { rig, home: rig.home, bin, state, helperPath };
}

beforeEach(async () => {
  bench = await makeBench();
});

after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

function current(): Bench {
  assert.ok(bench !== null);
  return bench;
}

async function run(cmd: string, args: Record<string, unknown>, on: Bench = current()): Promise<{ reply: Reply; raw: string }> {
  const result = await on.rig.exec({ target: "local", command: helperCommand(on.helperPath), stdin: helperStdin({ cmd, args }), timeoutMs: 60_000 });
  const line = result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
  return { reply: JSON.parse(line) as Reply, raw: result.stdout + result.stderr };
}

async function ok(cmd: string, args: Record<string, unknown>, on: Bench = current()): Promise<Record<string, unknown>> {
  const { reply } = await run(cmd, args, on);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

async function team(on: Bench = current()): Promise<void> {
  await ok("name-set", { identityId: ALEX, name: "Alex Lin" }, on);
  await ok("name-set", { identityId: SAM, name: "Sam Lee" }, on);
}

async function calls(on: Bench = current()): Promise<string[][]> {
  const text = await readFile(join(on.state, "calls.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string[]);
}

async function resetCalls(on: Bench = current()): Promise<void> {
  await rm(join(on.state, "calls.jsonl"), { force: true });
}

function changing(list: string[][]): string[][] {
  const reads = new Set(["show-environment", "is-enabled", "show"]);
  return list.filter((call) => (call[0] === "systemctl" && !reads.has(call[2] ?? "")) || (call[0] === "loginctl" && call[1] === "enable-linger") || call[0] === "ssh-keygen");
}

/** 给人复制的那条命令用同一份（relayTunnelFull 的 heredoc），cat 写进去时末尾多一个换行 */
function handUnit(relay: typeof RELAY, relaySshPort: number, sshdPort: number): string {
  const unit = relayTunnelUnit({ relay, relaySshPort, sshdPort });
  assert.ok(unit !== null);
  return `${unit}\n`;
}

const INSTALL = { identityId: ALEX, relay: RELAY, relaySshPort: 22, sshdPort: 22 };

describe("助手：中转站的转发钥匙", { skip: POSIX_ONLY }, () => {
  test("没有就生成一把 ed25519，回公钥那一行；再要一次还是这一把，不再生成", async () => {
    await team();
    const first = await ok("relay-key", { identityId: ALEX });
    assert.equal(first["created"], true);
    const pub = (await readFile(join(current().home, ".ssh/orbita_relay.pub"), "utf8")).trim();
    assert.equal(first["publicKey"], pub);
    assert.match(String(first["publicKey"]), /^ssh-ed25519 [A-Za-z0-9+/=]+ orbita-relay$/);
    const keygen = (await calls()).filter((call) => call[0] === "ssh-keygen");
    assert.deepEqual(keygen, [["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "orbita-relay", "-f", join(current().home, ".ssh/orbita_relay")]]);
    await resetCalls();
    const again = await ok("relay-key", { identityId: ALEX });
    assert.deepEqual(again, { publicKey: pub, created: false });
    assert.deepEqual(await calls(), []);
    assert.equal((await stat(join(current().home, ".ssh"))).mode & 0o777, 0o700);
  });

  test("~/.ssh 里别的钥匙一个字节都不动；回的、打出来的都没有私钥", async () => {
    await team();
    const ssh = join(current().home, ".ssh");
    await mkdir(ssh, { mode: 0o755 });
    const others: Record<string, string> = {
      id_ed25519: "-----BEGIN OPENSSH PRIVATE KEY-----\nmine\n-----END OPENSSH PRIVATE KEY-----\n",
      "id_ed25519.pub": "ssh-ed25519 AAAA mine\n",
      authorized_keys: "ssh-ed25519 AAAA someone\n",
      known_hosts: "relay.example.net ssh-ed25519 AAAA\n",
    };
    for (const [name, content] of Object.entries(others)) await writeFile(join(ssh, name), content);
    const { reply, raw } = await run("relay-key", { identityId: ALEX });
    assert.equal(reply.ok, true);
    assert.ok(!raw.includes(SECRET) && !raw.includes("PRIVATE KEY"), raw);
    for (const [name, content] of Object.entries(others)) assert.equal(await readFile(join(ssh, name), "utf8"), content, name);
    assert.deepEqual((await readdir(ssh)).sort(), [...Object.keys(others), "orbita_relay", "orbita_relay.pub"].sort());
    assert.equal((await stat(ssh)).mode & 0o777, 0o755);
  });

  test("照手工那条命令生成过的：认它，不重新生成", async () => {
    await team();
    await mkdir(join(current().home, ".ssh"), { mode: 0o700 });
    await writeFile(join(current().state, "seed"), "9");
    const made = await current().rig.exec({ target: "local", command: "ssh-keygen -q -t ed25519 -N '' -C orbita-relay -f ~/.ssh/orbita_relay", timeoutMs: 10_000 });
    assert.equal(made.code, 0, made.stderr);
    const pub = (await readFile(join(current().home, ".ssh/orbita_relay.pub"), "utf8")).trim();
    await resetCalls();
    assert.deepEqual(await ok("relay-key", { identityId: ALEX }), { publicKey: pub, created: false });
    assert.deepEqual(await calls(), []);
  });

  test("只有私钥：经 ssh-keygen -y 读出公钥，不写 .pub", async () => {
    await team();
    const ssh = join(current().home, ".ssh");
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "orbita_relay"), `-----BEGIN OPENSSH PRIVATE KEY-----\n${SECRET}\n-----END OPENSSH PRIVATE KEY-----\n`, { mode: 0o600 });
    const { reply, raw } = await run("relay-key", { identityId: ALEX });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const got = reply.data as Record<string, unknown>;
    assert.equal(got["created"], false);
    assert.match(String(got["publicKey"]), /^ssh-ed25519 \S+ derived$/);
    assert.ok(!raw.includes(SECRET));
    assert.deepEqual(await readdir(ssh), ["orbita_relay"]);
    assert.deepEqual((await calls()).map((call) => call.slice(0, 2)), [["ssh-keygen", "-y"]]);
  });

  test("只有 .pub 没有私钥：conflict，不生成、不盖掉它", async () => {
    await team();
    const ssh = join(current().home, ".ssh");
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "orbita_relay.pub"), "ssh-ed25519 AAAA left-over\n");
    const { reply } = await run("relay-key", { identityId: ALEX });
    assert.equal(reply.error?.code, "conflict");
    assert.equal(await readFile(join(ssh, "orbita_relay.pub"), "utf8"), "ssh-ed25519 AAAA left-over\n");
    assert.deepEqual(await calls(), []);
  });

  test(".pub 里不是一行公钥（夹着私钥）：failed，不回原文", async () => {
    await team();
    const ssh = join(current().home, ".ssh");
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "orbita_relay"), "x");
    await writeFile(join(ssh, "orbita_relay.pub"), `-----BEGIN OPENSSH PRIVATE KEY-----\n${SECRET}\n`);
    const { reply, raw } = await run("relay-key", { identityId: ALEX });
    assert.equal(reply.error?.code, "failed");
    assert.ok(!raw.includes(SECRET));
  });

  test("成员做不了（not-manager），什么都不生成", async () => {
    await team();
    const { reply } = await run("relay-key", { identityId: SAM });
    assert.equal(reply.error?.code, "not-manager");
    assert.deepEqual(await calls(), []);
  });
});

describe("助手：常驻转发", { skip: POSIX_ONLY }, () => {
  async function withKey(): Promise<void> {
    await team();
    await ok("relay-key", { identityId: ALEX });
    await resetCalls();
  }

  test("装上：服务文件与给人复制的那份逐字节相同；重载、开机自启、重启、linger；回 running", { skip: LINUX_ONLY }, async () => {
    await withKey();
    const done = await ok("relay-tunnel-install", INSTALL);
    assert.deepEqual(done, { changed: true, tunnel: { state: "running", target: { relay: RELAY, relaySshPort: 22, sshdPort: 22 }, atBoot: true } });
    assert.equal(await readFile(join(current().home, UNIT), "utf8"), handUnit(RELAY, 22, 22));
    assert.deepEqual(changing(await calls()), [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "orbita-relay.service"],
      ["systemctl", "--user", "restart", "orbita-relay.service"],
      ["loginctl", "enable-linger", userInfo().username],
    ]);
  });

  test("中转站 ssh 端口与这台 sshd 端口不是 22：照样同那份一致", { skip: LINUX_ONLY }, async () => {
    await withKey();
    const done = await ok("relay-tunnel-install", { ...INSTALL, relaySshPort: 2200, sshdPort: 2201 });
    assert.deepEqual((done["tunnel"] as Record<string, unknown>)["target"], { relay: RELAY, relaySshPort: 2200, sshdPort: 2201 });
    assert.equal(await readFile(join(current().home, UNIT), "utf8"), handUnit(RELAY, 2200, 2201));
  });

  test("同样的值再装一次：什么都不改（不写、不重载、不重启）", { skip: LINUX_ONLY }, async () => {
    await withKey();
    await ok("relay-tunnel-install", INSTALL);
    const before = await stat(join(current().home, UNIT));
    await resetCalls();
    const again = await ok("relay-tunnel-install", INSTALL);
    assert.equal(again["changed"], false);
    assert.equal((again["tunnel"] as Record<string, unknown>)["state"], "running");
    assert.deepEqual(changing(await calls()), []);
    assert.equal((await stat(join(current().home, UNIT))).mtimeMs, before.mtimeMs);
  });

  test("同一个中转站与端口只换了账号：也换掉、重启", { skip: LINUX_ONLY }, async () => {
    await withKey();
    await ok("relay-tunnel-install", INSTALL);
    await resetCalls();
    const done = await ok("relay-tunnel-install", { ...INSTALL, relay: { ...RELAY, account: "fwd" } });
    assert.equal(done["changed"], true);
    assert.equal(await readFile(join(current().home, UNIT), "utf8"), handUnit({ ...RELAY, account: "fwd" }, 22, 22));
    assert.ok(changing(await calls()).some((call) => call[2] === "restart"));
  });

  test("换了值：换掉旧的那一个（还是同一个服务），重启", { skip: LINUX_ONLY }, async () => {
    await withKey();
    await ok("relay-tunnel-install", INSTALL);
    await resetCalls();
    const moved = { host: "relay2.example.net", port: 2300, account: "fwd" };
    const done = await ok("relay-tunnel-install", { ...INSTALL, relay: moved });
    assert.equal(done["changed"], true);
    assert.equal(await readFile(join(current().home, UNIT), "utf8"), handUnit(moved, 22, 22));
    assert.deepEqual(await readdir(join(current().home, ".config/systemd/user")), ["orbita-relay.service"]);
    assert.deepEqual(changing(await calls()), [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "restart", "orbita-relay.service"],
    ]);
  });

  test("以前照着复制的命令手装过：认成同一个服务，值一样什么都不改；状态读得出它指向哪里", { skip: LINUX_ONLY }, async () => {
    await withKey();
    await mkdir(join(current().home, ".config/systemd/user"), { recursive: true });
    await writeFile(join(current().home, UNIT), handUnit(RELAY, 2200, 22));
    await writeFile(join(current().state, "enabled"), "yes");
    await writeFile(join(current().state, "service"), "running");
    const status = await ok("relay-tunnel-status", { identityId: SAM });
    assert.deepEqual(status["tunnel"], { state: "running", target: { relay: RELAY, relaySshPort: 2200, sshdPort: 22 }, atBoot: false });
    await resetCalls();
    const again = await ok("relay-tunnel-install", { ...INSTALL, relaySshPort: 2200 });
    assert.equal(again["changed"], false);
    assert.deepEqual(changing(await calls()), [["loginctl", "enable-linger", userInfo().username]]);
  });

  test("装上了但中转站不让连：not-connected，带最后的 ssh 原话（去掉 systemd 自己的话、截短）", { skip: LINUX_ONLY }, async () => {
    await withKey();
    await writeFile(join(current().state, "outcome"), "failing");
    await writeFile(
      join(current().state, "journal"),
      [
        "Started Orbita relay forward.",
        "tunnel@relay.example.net: Permission denied (publickey).",
        "orbita-relay.service: Main process exited, code=exited, status=255/EXCEPTION",
        "orbita-relay.service: Failed with result 'exit-code'.",
        "Error: remote port forwarding failed for listen port 2222",
        `x${"y".repeat(400)}`,
        "Scheduled restart job, restart counter is at 3.",
        "",
      ].join("\n"),
    );
    const done = await ok("relay-tunnel-install", INSTALL);
    const tunnel = done["tunnel"] as Record<string, unknown>;
    assert.equal(tunnel["state"], "not-connected");
    const detail = String(tunnel["detail"]);
    assert.ok(detail.startsWith("Error: remote port forwarding failed for listen port 2222\nxyyy"), detail);
    assert.ok(detail.length <= 300);
    assert.ok(!detail.includes("orbita-relay.service:"));
  });

  test("没有日志可读：说服务现在的状态", { skip: LINUX_ONLY }, async () => {
    await withKey();
    await writeFile(join(current().state, "outcome"), "failing");
    const tunnel = (await ok("relay-tunnel-install", INSTALL))["tunnel"] as Record<string, unknown>;
    assert.equal(tunnel["detail"], "orbita-relay.service is activating (auto-restart)");
  });

  test("还没有转发钥匙：no-key，不写服务文件", { skip: LINUX_ONLY }, async () => {
    await team();
    const { reply } = await run("relay-tunnel-install", INSTALL);
    assert.equal(reply.error?.code, "no-key");
    await assert.rejects(stat(join(current().home, ".config")));
  });

  test("没有 systemctl：unsupported（no-systemd），什么都不写", { skip: LINUX_ONLY }, async () => {
    const bare = await makeBench({ systemctl: false });
    await team(bare);
    await ok("relay-key", { identityId: ALEX }, bare);
    const done = await ok("relay-tunnel-install", INSTALL, bare);
    assert.equal(done["changed"], false);
    assert.equal((done["tunnel"] as Record<string, unknown>)["state"], "unsupported");
    assert.equal((done["tunnel"] as Record<string, unknown>)["reason"], "no-systemd");
    await assert.rejects(stat(join(bare.home, ".config")));
    assert.deepEqual((await ok("relay-tunnel-status", { identityId: ALEX }, bare))["tunnel"], done["tunnel"]);
  });

  test("有 systemctl 但没有用户实例：unsupported（no-user-manager），不写、不调别的", { skip: LINUX_ONLY }, async () => {
    await withKey();
    await writeFile(join(current().state, "no-user-manager"), "");
    const done = await ok("relay-tunnel-install", INSTALL);
    assert.deepEqual(done, { changed: false, tunnel: { state: "unsupported", reason: "no-user-manager", detail: "Failed to connect to bus: No medium found" } });
    await assert.rejects(stat(join(current().home, ".config")));
    assert.deepEqual(changing(await calls()), []);
  });

  test("校验：不合格的中转站、端口一律 invalid；成员装不了", async () => {
    await withKey();
    const bad: Record<string, unknown>[] = [
      { ...INSTALL, relay: { ...RELAY, host: "-oProxyCommand=sh" } },
      { ...INSTALL, relay: { ...RELAY, account: "t;id" } },
      { ...INSTALL, relay: { ...RELAY, port: 0 } },
      { ...INSTALL, relaySshPort: "22" },
      { ...INSTALL, sshdPort: 70000 },
      { identityId: ALEX, relay: RELAY },
    ];
    for (const args of bad) assert.equal((await run("relay-tunnel-install", args)).reply.error?.code, "invalid", JSON.stringify(args));
    assert.equal((await run("relay-tunnel-install", { ...INSTALL, identityId: SAM })).reply.error?.code, "not-manager");
    await assert.rejects(stat(join(current().home, ".config")));
  });

  test("状态：没装过是 absent", { skip: LINUX_ONLY }, async () => {
    await team();
    assert.deepEqual(await ok("relay-tunnel-status", { identityId: SAM }), { tunnel: { state: "absent" } });
  });

  test("删：指向这个中转站与端口的才删；停掉、删文件、重载；钥匙留着", { skip: LINUX_ONLY }, async () => {
    await withKey();
    await ok("relay-tunnel-install", INSTALL);
    const other = await ok("relay-tunnel-remove", { identityId: ALEX, relay: { host: "relay.example.net", port: 2223 } });
    assert.equal(other["removed"], false);
    await stat(join(current().home, UNIT));
    await resetCalls();
    const removed = await ok("relay-tunnel-remove", { identityId: ALEX, relay: { host: "RELAY.example.net", port: 2222 } });
    assert.deepEqual(removed, { removed: true, tunnel: { state: "absent" } });
    await assert.rejects(stat(join(current().home, UNIT)));
    assert.deepEqual(changing(await calls()), [
      ["systemctl", "--user", "disable", "--now", "orbita-relay.service"],
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "reset-failed", "orbita-relay.service"],
    ]);
    await stat(join(current().home, ".ssh/orbita_relay"));
    await stat(join(current().home, ".ssh/orbita_relay.pub"));
    assert.deepEqual(await ok("relay-tunnel-remove", { identityId: ALEX }), { removed: false, tunnel: { state: "absent" } });
  });

  test("删：读不出指向哪里的（别人改过的）只在不指定中转站时删；成员删不了", async () => {
    await withKey();
    await mkdir(join(current().home, ".config/systemd/user"), { recursive: true });
    await writeFile(join(current().home, UNIT), "[Service]\nExecStart=/usr/bin/autossh -M 0 somewhere\n");
    assert.equal((await ok("relay-tunnel-remove", { identityId: ALEX, relay: { host: "relay.example.net", port: 2222 } }))["removed"], false);
    assert.equal((await run("relay-tunnel-remove", { identityId: SAM })).reply.error?.code, "not-manager");
    await stat(join(current().home, UNIT));
    assert.equal((await ok("relay-tunnel-remove", { identityId: ALEX }))["removed"], true);
    await assert.rejects(stat(join(current().home, UNIT)));
  });
});

describe("助手：经中转站进来的收不收密码，在这台上问本机", { skip: POSIX_ONLY }, () => {
  test("问的是本机给的 sshd 端口；不读用户的 ssh 配置与 known_hosts、不认证；回退出码与原话", async () => {
    await team();
    await writeFile(join(current().state, "ssh-stderr"), "me@localhost: Permission denied (publickey,password).\n");
    const data = await ok("relay-auth", { identityId: SAM, sshdPort: 2201 });
    assert.deepEqual(data, { exit: 255, stderr: "me@localhost: Permission denied (publickey,password)." });
    const ssh = (await calls()).filter((call) => call[0] === "ssh");
    assert.equal(ssh.length, 1);
    const args = ssh[0]?.slice(1) ?? [];
    assert.deepEqual(args.slice(0, 2), ["-F", "/dev/null"]);
    for (const option of ["BatchMode=yes", "PreferredAuthentications=none", "UserKnownHostsFile=/dev/null", "GlobalKnownHostsFile=/dev/null", "ControlPath=none"]) {
      assert.ok(args.includes(option), option);
    }
    assert.deepEqual(args.slice(-4), ["-p", "2201", "localhost", "true"]);
  });

  test("原话很长时留最后那一截（Permission denied 在最后）", async () => {
    await team();
    await writeFile(join(current().state, "ssh-stderr"), `${"banner line\n".repeat(80)}me@localhost: Permission denied (publickey).\n`);
    const data = await ok("relay-auth", { identityId: ALEX, sshdPort: 22 });
    assert.match(String(data["stderr"]), /Permission denied \(publickey\)\.$/);
  });

  test("没起名字不问；端口不合格 invalid；没有 ssh 命令 failed", async () => {
    assert.equal((await run("relay-auth", { identityId: ALEX, sshdPort: 22 })).reply.error?.code, "no-identity");
    await team();
    assert.equal((await run("relay-auth", { identityId: ALEX, sshdPort: 0 })).reply.error?.code, "invalid");
    assert.equal((await run("relay-auth", { identityId: ALEX, sshdPort: "22" })).reply.error?.code, "invalid");
    const bare = await makeBench({ ssh: false });
    await team(bare);
    assert.equal((await run("relay-auth", { identityId: ALEX, sshdPort: 22 }, bare)).reply.error?.code, "failed");
  });
});
