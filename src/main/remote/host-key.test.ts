/**
 * 第一次连的主机密钥：注入的执行器扮演 ssh（-G 读配置、按参数里的临时 known_hosts 写一行），ssh-keygen 用本机真的
 * （-F 查、-H 散列、-l 算指纹对照）。不连任何主机，不碰真 ~/.ssh。
 */
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { HostKeyService, hostKeyFetchArgs, notFoundAfterWrite, sshConfigPath, sshConfigPaths, sshFingerprint } from "./host-key.ts";
import { runLocal, type LocalRunner, type LocalRunResult } from "./local-run.ts";
import { childEnv } from "../../shared/test-env.test-util.ts";

let root = "";
before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-hostkey-test-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

function hostKey(kind: "ed25519" | "ecdsa" | "rsa", dir: string): { line: string; fingerprint: string } {
  const file = join(dir, `host_${kind}_${Math.random().toString(16).slice(2)}`);
  execFileSync("ssh-keygen", ["-q", "-t", kind, "-N", "", "-C", "", "-f", file], { env: childEnv() });
  const [type = "", body = ""] = execFileSync("cat", [`${file}.pub`], { encoding: "utf8" }).trim().split(" ");
  const fingerprint = execFileSync("ssh-keygen", ["-l", "-E", "sha256", "-f", `${file}.pub`], { encoding: "utf8", env: childEnv() }).split(" ")[1] ?? "";
  return { line: `${type} ${body}`, fingerprint };
}

/** 没找到时 ssh-keygen -F 退 1 */
function keygenFinds(name: string, file: string): boolean {
  try {
    return execFileSync("ssh-keygen", ["-F", name, "-f", file], { encoding: "utf8", stdio: "pipe", env: childEnv() }).trim() !== "";
  } catch {
    return false;
  }
}

const ok0 = (stdout = "", stderr = "", code: number | null = 0): LocalRunResult => ({ code, stdout, stderr, timedOut: false, spawnError: null });

interface FakeSsh {
  run: LocalRunner;
  /** 对方此刻出示的主机密钥（「类型 本体」） */
  present: (line: string) => void;
  /** ssh 写进临时 known_hosts 时用的名字 */
  name: (value: string) => void;
  fetchArgs: () => string[][];
  configArgs: () => string[][];
  stderr: (value: string) => void;
}

function fakeSsh(config: string): FakeSsh {
  let current = "";
  let hostName = "gpubox";
  let extraStderr = "";
  const fetches: string[][] = [];
  const configs: string[][] = [];
  const run: LocalRunner = async (file, args, timeoutMs) => {
    if (file === "ssh" && args[0] === "-G") {
      configs.push([...args]);
      return ok0(config);
    }
    if (file === "ssh") {
      fetches.push([...args]);
      const option = args.find((arg) => arg.startsWith("UserKnownHostsFile="));
      if (option === undefined) throw new Error("no UserKnownHostsFile");
      const path = option.slice("UserKnownHostsFile=".length).replace(/^"|"$/g, "").replaceAll("%%", "%");
      // 同 OpenSSH：-p 给了非 22 的端口，known_hosts 里记成 [主机]:端口；22 照旧只写主机
      const p = args.indexOf("-p");
      const port = p < 0 ? null : (args[p + 1] ?? null);
      const written = port === null || port === "22" || hostName.startsWith("[") ? hostName : `[${hostName}]:${port}`;
      if (extraStderr === "") await writeFile(path, `${written} ${current}\n`, { flag: "a" });
      return ok0("", `${extraStderr}\ndev@gpubox: Permission denied (publickey).`, 255);
    }
    return runLocal(file, args, timeoutMs);
  };
  return {
    run,
    present: (line) => (current = line),
    name: (value) => (hostName = value),
    fetchArgs: () => fetches,
    configArgs: () => configs,
    stderr: (value) => (extraStderr = value),
  };
}

async function setup(name: string, opts: { hashed?: boolean; global?: string } = {}) {
  const dir = join(root, name);
  const home = join(dir, "home");
  const temp = join(dir, "tmp");
  await mkdir(home, { recursive: true });
  await mkdir(temp, { recursive: true });
  const userFile = join(home, ".ssh", "known_hosts");
  const globalFile = join(dir, "ssh_known_hosts");
  if (opts.global !== undefined) await writeFile(globalFile, opts.global);
  const config = [
    "user dev",
    "hostname gpubox",
    "port 22",
    `hashknownhosts ${opts.hashed === true ? "yes" : "no"}`,
    `globalknownhostsfile ${globalFile}`,
    `userknownhostsfile ${userFile} ${join(home, ".ssh", "known_hosts2")}`,
  ].join("\n");
  const ssh = fakeSsh(config);
  let clock = 1_000_000;
  const service = new HostKeyService({ run: ssh.run, home, tempRoot: temp, now: () => clock });
  return { dir, home, temp, userFile, ssh, service, tick: (ms: number) => (clock += ms) };
}

describe("第一次连：读出主机指纹、确认后只记读出来的那一把", () => {
  it("指纹与 ssh-keygen -l 一致；确认后 known_hosts 里恰好多了那一行，ssh-keygen -F 找得到；临时目录不留", async () => {
    const { userFile, ssh, service, temp } = await setup("basic");
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok, JSON.stringify(scan));
    strictEqual(scan.key.fingerprint, key.fingerprint);
    strictEqual(scan.key.type, "ssh-ed25519");
    strictEqual(sshFingerprint(key.line.split(" ")[1] ?? ""), key.fingerprint);
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${key.line}\n`);
    ok(execFileSync("ssh-keygen", ["-F", "gpubox", "-f", userFile], { encoding: "utf8", env: childEnv() }).includes(key.line));
    deepStrictEqual(execFileSync("ls", ["-A", temp], { encoding: "utf8" }).trim(), "");
  });

  it("确认了 A、对方之后换成 B：记下的是 A（确认时不重新连）；再读一次 B 就是 changed，不给一键接受", async () => {
    const { userFile, ssh, service } = await setup("swap");
    const a = hostKey("ed25519", root);
    const b = hostKey("ed25519", root);
    ssh.present(a.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    const fetchesBefore = ssh.fetchArgs().length;
    ssh.present(b.line);
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(ssh.fetchArgs().length, fetchesBefore, "确认时又连了一次");
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${a.line}\n`);
    const again = await service.scan("dev@gpubox");
    deepStrictEqual(again.ok ? "ok" : again.failure, "changed");
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${a.line}\n`);
  });

  it("本机已经记着这台主机的别的钥（哪怕类型不同，或在系统的 known_hosts 里）：changed，文件一个字节都不动", async () => {
    const rsa = hostKey("rsa", root);
    const ed = hostKey("ed25519", root);
    const user = await setup("other-type");
    await mkdir(join(user.home, ".ssh"), { recursive: true });
    const original = `# mine\ngpubox ${rsa.line}\n`;
    await writeFile(user.userFile, original);
    user.ssh.present(ed.line);
    const scan = await user.service.scan("dev@gpubox");
    deepStrictEqual(scan.ok ? "ok" : scan.failure, "changed");
    strictEqual(await readFile(user.userFile, "utf8"), original);

    const global = await setup("global", { global: `gpubox ${rsa.line}\n` });
    global.ssh.present(ed.line);
    const fromGlobal = await global.service.scan("dev@gpubox");
    deepStrictEqual(fromGlobal.ok ? "ok" : fromGlobal.failure, "changed");
  });

  it("临时文件里读出两把不同的合格主机密钥：不知道该显示哪把，读失败、不发令牌，known_hosts 一个字节不写", async () => {
    const { userFile, ssh, service, temp } = await setup("two-keys");
    const a = hostKey("ed25519", root);
    const b = hostKey("ecdsa", root);
    ssh.present(`${a.line}\ngpubox ${b.line}`);
    const scan = await service.scan("dev@gpubox");
    deepStrictEqual(scan.ok ? "ok" : scan.failure, "failed");
    ok(!("key" in scan), "读失败还给了令牌");
    await rejects(readFile(userFile, "utf8"));
    deepStrictEqual(execFileSync("ls", ["-A", temp], { encoding: "utf8" }).trim(), "");
  });

  it("读的时候 ssh 自己说密钥变了：changed", async () => {
    const { ssh, service } = await setup("ssh-says-changed");
    ssh.present(hostKey("ed25519", root).line);
    ssh.stderr("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.");
    const scan = await service.scan("dev@gpubox");
    deepStrictEqual(scan.ok ? "ok" : scan.failure, "changed");
  });

  it("读完、确认之前本机被记上了别的钥：确认时拒（changed），不追加", async () => {
    const { userFile, home, ssh, service } = await setup("late");
    const a = hostKey("ed25519", root);
    ssh.present(a.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    await mkdir(join(home, ".ssh"), { recursive: true });
    const other = `gpubox ${hostKey("ecdsa", root).line}\n`;
    await writeFile(userFile, other);
    deepStrictEqual((await service.trust(scan.key.token)).ok, false);
    strictEqual(await readFile(userFile, "utf8"), other);
  });

  it("非默认端口 / 别名：ssh 写的名字（[主机]:端口）原样记下，下次 ssh 查得到", async () => {
    const { userFile, ssh, service } = await setup("port");
    const key = hostKey("ecdsa", root);
    ssh.name("[gpubox.lab]:2222");
    ssh.present(key.line);
    const scan = await service.scan("gpubox-alias");
    ok(scan.ok);
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(await readFile(userFile, "utf8"), `[gpubox.lab]:2222 ${key.line}\n`);
    ok(execFileSync("ssh-keygen", ["-F", "[gpubox.lab]:2222", "-f", userFile], { encoding: "utf8", env: childEnv() }).includes(key.line));
  });

  it("不带端口的地址：-G 与读钥都没有 -p，目标原样；记下的一行同以前（主机 类型 本体）", async () => {
    const { userFile, ssh, service } = await setup("no-port");
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    deepStrictEqual(ssh.configArgs(), [["-G", "--", "dev@gpubox"]]);
    ok(!(ssh.fetchArgs()[0] ?? []).includes("-p"));
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${key.line}\n`);
  });

  it("地址带端口（dev@gpubox:2201）：-G 与读钥都带 -p 2201、目标不带端口；记成 [gpubox]:2201，核对按这个名字找得到", async () => {
    const { userFile, ssh, home, temp } = await setup("with-port");
    const watched = watchLookups(ssh.run);
    const service = new HostKeyService({ run: watched.run, home, tempRoot: temp });
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const scan = await service.scan("dev@gpubox:2201");
    ok(scan.ok, JSON.stringify(scan));
    deepStrictEqual(ssh.configArgs(), [["-G", "-p", "2201", "--", "dev@gpubox"]]);
    const fetch = ssh.fetchArgs()[0] ?? [];
    deepStrictEqual(fetch.slice(-5), ["-p", "2201", "--", "dev@gpubox", "true"]);
    ok(!fetch.some((arg) => arg.includes("gpubox:2201")), fetch.join(" "));
    ok(watched.lookups.every((lookup) => lookup[1] === "[gpubox]:2201"), JSON.stringify(watched.lookups));
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(await readFile(userFile, "utf8"), `[gpubox]:2201 ${key.line}\n`);
    deepStrictEqual(watched.lookups.at(-1), ["-F", "[gpubox]:2201", "-f", userFile]);
    ok(execFileSync("ssh-keygen", ["-F", "[gpubox]:2201", "-f", userFile], { encoding: "utf8", env: childEnv() }).includes(key.line));
    // 只记了 2201 这一条：同名主机的默认端口没有被一并信任
    strictEqual(keygenFinds("gpubox", userFile), false);
    strictEqual(keygenFinds("[gpubox]:2202", userFile), false);
  });

  it("同一主机名、另一个端口是另一条：记着 22 与 2201 的钥不挡读 2202；确认 2202 只多一行 [gpubox]:2202", async () => {
    const { userFile, home, ssh, service } = await setup("other-port");
    const k22 = hostKey("ed25519", root);
    const k2201 = hostKey("ed25519", root);
    const k2202 = hostKey("ed25519", root);
    await mkdir(join(home, ".ssh"), { recursive: true });
    const original = `gpubox ${k22.line}\n[gpubox]:2201 ${k2201.line}\n`;
    await writeFile(userFile, original);
    ssh.present(k2202.line);
    const scan = await service.scan("dev@gpubox:2202");
    ok(scan.ok, JSON.stringify(scan));
    strictEqual(scan.key.fingerprint, k2202.fingerprint);
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(await readFile(userFile, "utf8"), `${original}[gpubox]:2202 ${k2202.line}\n`);
    // 同一个端口上换了钥照样是 changed（端口不同才算另一条）
    ssh.present(hostKey("ed25519", root).line);
    const again = await service.scan("dev@gpubox:2201");
    deepStrictEqual(again.ok ? "ok" : again.failure, "changed");
  });

  it("写明 :22 同不写：-p 22，记下的一行就是 gpubox（与不写端口的同一条）", async () => {
    const { userFile, ssh, service } = await setup("port-22");
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const scan = await service.scan("dev@gpubox:22");
    ok(scan.ok);
    deepStrictEqual(ssh.configArgs(), [["-G", "-p", "22", "--", "dev@gpubox"]]);
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${key.line}\n`);
  });

  it("HashKnownHosts=yes：追加的是散列过的一行，ssh-keygen -F 照样找得到；原有内容（末尾没换行）原样保留、先补换行", async () => {
    const { userFile, home, ssh, service } = await setup("hashed", { hashed: true });
    await mkdir(join(home, ".ssh"), { recursive: true });
    await writeFile(userFile, "labbox ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOdmWXbfDXoJ5/sQjM7x1rx4/4bFsVTDDf5UVg2GEU6C");
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    const text = await readFile(userFile, "utf8");
    const lines = text.split("\n");
    strictEqual(lines[0], "labbox ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOdmWXbfDXoJ5/sQjM7x1rx4/4bFsVTDDf5UVg2GEU6C");
    ok(lines[1]?.startsWith("|1|"), text);
    ok(lines[1]?.endsWith(key.line));
    ok(!text.includes("gpubox "));
    ok(execFileSync("ssh-keygen", ["-F", "gpubox", "-f", userFile], { encoding: "utf8", env: childEnv() }).includes(key.line));
  });

  it("token：不认识的、用过的、放超过 10 分钟的都是 expired，什么都不写", async () => {
    const { userFile, ssh, service, tick } = await setup("tokens");
    ssh.present(hostKey("ed25519", root).line);
    deepStrictEqual((await service.trust("0".repeat(32))).ok, false);
    const first = await service.scan("dev@gpubox");
    ok(first.ok);
    tick(11 * 60_000);
    const expired = await service.trust(first.key.token);
    deepStrictEqual(expired.ok ? "ok" : expired.failure, "expired");
    const second = await service.scan("dev@gpubox");
    ok(second.ok);
    deepStrictEqual(await service.trust(second.key.token), { ok: true });
    const reused = await service.trust(second.key.token);
    deepStrictEqual(reused.ok ? "ok" : reused.failure, "expired");
    strictEqual((await readFile(userFile, "utf8")).split("\n").filter((l) => l !== "").length, 1);
  });

  it("读主机密钥的那次连接：accept-new 只写进临时文件，所有登录方式都关、不复用连接、不转发；不碰用户的 known_hosts", async () => {
    const { ssh, service, userFile } = await setup("args");
    ssh.present(hostKey("ed25519", root).line);
    await service.scan("dev@gpubox");
    const args = ssh.fetchArgs()[0] ?? [];
    for (const option of [
      "StrictHostKeyChecking=accept-new",
      "BatchMode=yes",
      "HashKnownHosts=no",
      "UpdateHostKeys=no",
      "ControlMaster=no",
      "ControlPath=none",
      "PubkeyAuthentication=no",
      "PasswordAuthentication=no",
      "KbdInteractiveAuthentication=no",
      "ClearAllForwardings=yes",
      "ForwardAgent=no",
      "PermitLocalCommand=no",
    ]) {
      ok(args.includes(option), option);
    }
    ok(!args.join(" ").includes(userFile));
    deepStrictEqual(args.slice(-3), ["--", "dev@gpubox", "true"]);
    deepStrictEqual(hostKeyFetchArgs("-x", '"/t/k"').slice(-3), ["--", "-x", "true"]);
  });

  it("做不了就说做不了：ssh -G 失败、UserKnownHostsFile=none 都是 unsupported", async () => {
    const failing = new HostKeyService({ run: () => Promise.resolve(ok0("", "command-line line 0: garbage", 255)), home: root, tempRoot: root });
    const a = await failing.scan("dev@gpubox");
    deepStrictEqual(a.ok ? "ok" : a.failure, "unsupported");
    const none = new HostKeyService({ run: () => Promise.resolve(ok0("userknownhostsfile none\n")), home: root, tempRoot: root });
    const b = await none.scan("dev@gpubox");
    deepStrictEqual(b.ok ? "ok" : b.failure, "unsupported");
  });

  it("~ 开头的 known_hosts 路径按本机家目录展开", async () => {
    const dir = join(root, "tilde");
    const home = join(dir, "home");
    await mkdir(home, { recursive: true });
    const ssh = fakeSsh("hashknownhosts no\nuserknownhostsfile ~/.ssh/known_hosts\nglobalknownhostsfile none\n");
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const service = new HostKeyService({ run: ssh.run, home, tempRoot: dir });
    const scan = await service.scan("gpubox");
    ok(scan.ok);
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(await readFile(join(home, ".ssh", "known_hosts"), "utf8"), `gpubox ${key.line}\n`);
  });

  if (process.platform === "win32") {
    it("Windows 上 Git for Windows 的 ssh 给 MSYS 路径：确认后写进它指向的 known_hosts（不是 C:\\c\\...）", async () => {
      const dir = join(root, "msys-with-git-ssh");
      const home = join(dir, "home");
      const temp = join(dir, "tmp");
      await mkdir(home, { recursive: true });
      await mkdir(temp, { recursive: true });
      const userFile = join(home, ".ssh", "known_hosts");
      const toMsys = (value: string): string => `/${value.slice(0, 1).toLowerCase()}/${value.slice(3).replaceAll("\\", "/")}`;
      const ssh = fakeSsh(`hashknownhosts no\nuserknownhostsfile ${toMsys(userFile)} ${toMsys(userFile + "2")}\nglobalknownhostsfile none\n`);
      const key = hostKey("ed25519", root);
      ssh.present(key.line);
      const service = new HostKeyService({ run: ssh.run, home, tempRoot: temp });
      const scan = await service.scan("dev@gpubox");
      ok(scan.ok);
      deepStrictEqual(await service.trust(scan.key.token), { ok: true });
      strictEqual(await readFile(userFile, "utf8"), `gpubox ${key.line}\n`);
    });
  }
});

describe("按邀请里的指纹确认（2026-12-24）：比的是这一次读出来的那一把，记下的也正是它", () => {
  it("邀请里写着几把（ed25519、ecdsa、rsa），读出来的是其中一把：记下它，与人点确认时一模一样", async () => {
    const { userFile, ssh, service } = await setup("invite-match");
    const ed = hostKey("ed25519", root);
    const ecdsa = hostKey("ecdsa", root);
    const rsa = hostKey("rsa", root);
    ssh.present(ecdsa.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    deepStrictEqual(await service.trust(scan.key.token, [ed.fingerprint, ecdsa.fingerprint, rsa.fingerprint]), { ok: true });
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${ecdsa.line}\n`);
  });

  it("对不上：什么都不写、token 作废；原话里写着读出来的与邀请里的", async () => {
    const { userFile, ssh, service } = await setup("invite-mismatch");
    const real = hostKey("ed25519", root);
    const invited = hostKey("ed25519", root);
    ssh.present(real.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    const result = await service.trust(scan.key.token, [invited.fingerprint]);
    ok(!result.ok && result.failure === "mismatch", JSON.stringify(result));
    ok(result.detail.includes(real.fingerprint) && result.detail.includes(invited.fingerprint), result.detail);
    await rejects(readFile(userFile, "utf8"), /ENOENT/);
    const again = await service.trust(scan.key.token);
    deepStrictEqual(again.ok ? "ok" : again.failure, "expired");
  });

  it("读完之后对方换了钥、邀请里写的正是新的那把：仍是 mismatch——比的是读出来的那一把，不是邀请自己，也不重新连", async () => {
    const { userFile, ssh, service } = await setup("invite-swap");
    const a = hostKey("ed25519", root);
    const b = hostKey("ed25519", root);
    ssh.present(a.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    ssh.present(b.line);
    const fetches = ssh.fetchArgs().length;
    const result = await service.trust(scan.key.token, [b.fingerprint]);
    deepStrictEqual(result.ok ? "ok" : result.failure, "mismatch");
    strictEqual(ssh.fetchArgs().length, fetches);
    await rejects(readFile(userFile, "utf8"), /ENOENT/);
  });

  it("邀请里的指纹是空列表：不是「不核对」——对不上、什么都不写、token 作废", async () => {
    const { userFile, ssh, service } = await setup("invite-empty");
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    const result = await service.trust(scan.key.token, []);
    deepStrictEqual(result.ok ? "ok" : result.failure, "mismatch");
    await rejects(readFile(userFile, "utf8"), /ENOENT/);
    const again = await service.trust(scan.key.token);
    deepStrictEqual(again.ok ? "ok" : again.failure, "expired");
  });

  it("只差一点的都不算：少一个字符（前缀）、改一个字符、大小写不同、前缀小写", async () => {
    const key = hostKey("ed25519", root);
    const body = key.fingerprint.slice("SHA256:".length);
    const last = body.slice(-1);
    const near = [
      key.fingerprint.slice(0, -1),
      `${key.fingerprint.slice(0, -1)}${last === "A" ? "E" : "A"}`,
      `SHA256:${body.toLowerCase() === body ? body.toUpperCase() : body.toLowerCase()}`,
      `sha256:${body}`,
      `${key.fingerprint} `,
    ];
    for (const [index, candidate] of near.entries()) {
      const { userFile, ssh, service } = await setup(`invite-near-${String(index)}`);
      ssh.present(key.line);
      const scan = await service.scan("dev@gpubox");
      ok(scan.ok);
      const result = await service.trust(scan.key.token, [candidate]);
      deepStrictEqual(result.ok ? "ok" : result.failure, "mismatch", candidate);
      await rejects(readFile(userFile, "utf8"), /ENOENT/);
    }
  });
});

describe("邀请里的指纹也比本机早就记着的那几把（2026-12-24）：只读 known_hosts，不连主机、不写", () => {
  async function recordedSetup(name: string, opts: { port?: number; alias?: string; user?: string; global?: string } = {}) {
    const dir = join(root, name);
    const home = join(dir, "home");
    await mkdir(join(home, ".ssh"), { recursive: true });
    const userFile = join(home, ".ssh", "known_hosts");
    const globalFile = join(dir, "ssh_known_hosts");
    if (opts.user !== undefined) await writeFile(userFile, opts.user);
    if (opts.global !== undefined) await writeFile(globalFile, opts.global);
    const config = [
      "user dev",
      "hostname gpubox",
      `port ${String(opts.port ?? 22)}`,
      ...(opts.alias === undefined ? [] : [`hostkeyalias ${opts.alias}`]),
      `globalknownhostsfile ${globalFile}`,
      `userknownhostsfile ${userFile} ${join(home, ".ssh", "known_hosts2")}`,
    ].join("\n");
    const ssh = fakeSsh(config);
    const service = new HostKeyService({ run: ssh.run, home, tempRoot: dir });
    return { userFile, ssh, service };
  }

  it("记着的那一把在邀请里：一致；文件一个字节都不动，也没有发起过连接", async () => {
    const ed = hostKey("ed25519", root);
    const other = hostKey("ecdsa", root);
    const { userFile, ssh, service } = await recordedSetup("rec-match", { user: `gpubox ${ed.line}\n` });
    deepStrictEqual(await service.recorded("dev@gpubox", [other.fingerprint, ed.fingerprint]), { kind: "match" });
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${ed.line}\n`);
    strictEqual(ssh.fetchArgs().length, 0);
  });

  it("记着的那一把不在邀请里：对不上，原话里有记着的与邀请里的；文件不动", async () => {
    const mine = hostKey("ed25519", root);
    const invited = hostKey("ed25519", root);
    const { userFile, service } = await recordedSetup("rec-mismatch", { user: `gpubox ${mine.line}\n` });
    const result = await service.recorded("dev@gpubox", [invited.fingerprint]);
    ok(result.kind === "mismatch", JSON.stringify(result));
    ok(result.detail.includes(mine.fingerprint) && result.detail.includes(invited.fingerprint), result.detail);
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${mine.line}\n`);
  });

  it("带端口：按 [主机]:端口 找，不拿不带端口的那一行；反过来不带端口的地址也不拿 [主机]:端口 那一行", async () => {
    const plain = hostKey("ed25519", root);
    const ported = hostKey("ed25519", root);
    const user = `gpubox ${plain.line}\n[gpubox]:2201 ${ported.line}\n`;
    const on2201 = await recordedSetup("rec-port", { port: 2201, user });
    deepStrictEqual(await on2201.service.recorded("dev@gpubox:2201", [ported.fingerprint]), { kind: "match" });
    deepStrictEqual((await on2201.service.recorded("dev@gpubox:2201", [plain.fingerprint])).kind, "mismatch");
    const on22 = await recordedSetup("rec-port-22", { user });
    deepStrictEqual(await on22.service.recorded("dev@gpubox", [plain.fingerprint]), { kind: "match" });
    deepStrictEqual((await on22.service.recorded("dev@gpubox", [ported.fingerprint])).kind, "mismatch");
  });

  it("HostKeyAlias：按别名找（不加端口，同 ssh）", async () => {
    const key = hostKey("ed25519", root);
    const { service } = await recordedSetup("rec-alias", { port: 2201, alias: "lab-gpu", user: `lab-gpu ${key.line}\n` });
    deepStrictEqual(await service.recorded("dev@gpubox:2201", [key.fingerprint]), { kind: "match" });
  });

  it("散列过的行（HashKnownHosts=yes 写的）：照样认得，一致与对不上都分得清", async () => {
    const key = hostKey("ed25519", root);
    const stranger = hostKey("ed25519", root);
    const { userFile, service } = await recordedSetup("rec-hashed", { user: `gpubox ${key.line}\n` });
    execFileSync("ssh-keygen", ["-H", "-f", userFile], { stdio: "pipe", env: childEnv() });
    ok((await readFile(userFile, "utf8")).startsWith("|1|"));
    deepStrictEqual(await service.recorded("dev@gpubox", [key.fingerprint]), { kind: "match" });
    deepStrictEqual((await service.recorded("dev@gpubox", [stranger.fingerprint])).kind, "mismatch");
  });

  it("记着不止一种类型：每一把都在邀请里才一致；有一把不在（哪怕另一把在）就是对不上；系统的 known_hosts 也算", async () => {
    const ed = hostKey("ed25519", root);
    const rsa = hostKey("rsa", root);
    const ecdsa = hostKey("ecdsa", root);
    const both = await recordedSetup("rec-multi", { user: `gpubox ${ed.line}\ngpubox ${rsa.line}\n` });
    deepStrictEqual(await both.service.recorded("dev@gpubox", [ed.fingerprint, ecdsa.fingerprint, rsa.fingerprint]), { kind: "match" });
    const partial = await both.service.recorded("dev@gpubox", [ed.fingerprint]);
    ok(partial.kind === "mismatch" && partial.detail.includes(rsa.fingerprint) && !partial.detail.includes(`recorded for gpubox: ${ed.fingerprint}`), JSON.stringify(partial));
    const global = await recordedSetup("rec-global", { user: `gpubox ${ed.line}\n`, global: `gpubox ${ecdsa.line}\n` });
    deepStrictEqual((await global.service.recorded("dev@gpubox", [ed.fingerprint])).kind, "mismatch");
    deepStrictEqual(await global.service.recorded("dev@gpubox", [ed.fingerprint, ecdsa.fingerprint]), { kind: "match" });
  });

  it("读不出记着的是哪一把：unknown（不说一致）——没有文件、只有证书颁发者那种行、ssh -G 失败", async () => {
    const key = hostKey("ed25519", root);
    const none = await recordedSetup("rec-none");
    deepStrictEqual((await none.service.recorded("dev@gpubox", [key.fingerprint])).kind, "unknown");
    const ca = await recordedSetup("rec-ca", { user: `@cert-authority gpubox ${key.line}\n` });
    deepStrictEqual((await ca.service.recorded("dev@gpubox", [key.fingerprint])).kind, "unknown");
    const broken = new HostKeyService({ run: async () => ok0("", "bad config", 255), home: root, tempRoot: root });
    deepStrictEqual((await broken.recorded("dev@gpubox", [key.fingerprint])).kind, "unknown");
  });

  it("邀请里一个指纹都没有不是「不核对」：直接对不上", async () => {
    const key = hostKey("ed25519", root);
    const { service } = await recordedSetup("rec-empty", { user: `gpubox ${key.line}\n` });
    deepStrictEqual((await service.recorded("dev@gpubox", [])).kind, "mismatch");
  });
});

describe("ssh -G 的 known_hosts 路径（Git for Windows 的 ssh 给的是 MSYS 形态）", () => {
  it("win32：/c/... 与 /cygdrive/c/... 还原成盘符路径，带空格的家目录不拆", () => {
    deepStrictEqual(
      sshConfigPaths("/c/Users/Alex Lin/.ssh/known_hosts /c/Users/Alex Lin/.ssh/known_hosts2 /c/Users/Alex Lin/keys/my known_hosts", "C:\\Users\\Alex Lin", "win32"),
      ["C:\\Users\\Alex Lin\\.ssh\\known_hosts", "C:\\Users\\Alex Lin\\.ssh\\known_hosts2", "C:\\Users\\Alex Lin\\keys\\my known_hosts"],
    );
    deepStrictEqual(sshConfigPaths("/cygdrive/d/keys/known_hosts", "C:\\Users\\Alex Lin", "win32"), ["D:\\keys\\known_hosts"]);
  });

  it("非 win32 的 /home/... 不动；~ 走 join(home, …)；Windows 原生 C:/... 原样", () => {
    deepStrictEqual(sshConfigPaths("/home/alex/.ssh/known_hosts /etc/ssh/ssh_known_hosts", "/home/alex", "linux"), [
      "/home/alex/.ssh/known_hosts",
      "/etc/ssh/ssh_known_hosts",
    ]);
    const home = join(root, "tilde-home");
    deepStrictEqual(sshConfigPaths("~/.ssh/known_hosts ~", home), [join(home, ".ssh/known_hosts"), home]);
    deepStrictEqual(sshConfigPaths("C:/keys/known_hosts", "C:\\Users\\Alex Lin", "win32"), ["C:/keys/known_hosts"]);
  });
});

/** 在 fakeSsh 外面再包一层：记下每一次 ssh-keygen -F 的参数；hide 为真时 -F 一律答「没找到」（扮演写了却查不到） */
function watchLookups(inner: LocalRunner): { run: LocalRunner; lookups: string[][]; hide: (value: boolean) => void } {
  const lookups: string[][] = [];
  let hidden = false;
  const run: LocalRunner = async (file, args, timeoutMs) => {
    if (file === "ssh-keygen" && args[0] === "-F") {
      lookups.push([...args]);
      if (hidden) return ok0("", "", 1);
    }
    return inner(file, args, timeoutMs);
  };
  return { run, lookups, hide: (value) => (hidden = value) };
}

describe("确认之后用 ssh-keygen -F 在写的那个文件里再找一遍", () => {
  it("找得到：ok；核对用的正是追加时的名字（[主机]:端口）与文件", async () => {
    const { userFile, ssh, home, temp } = await setup("verify-found");
    const watched = watchLookups(ssh.run);
    const service = new HostKeyService({ run: watched.run, home, tempRoot: temp });
    const key = hostKey("ed25519", root);
    ssh.name("[gpubox.lab]:2222");
    ssh.present(key.line);
    const scan = await service.scan("gpubox-alias");
    ok(scan.ok);
    deepStrictEqual(await service.trust(scan.key.token), { ok: true });
    strictEqual(await readFile(userFile, "utf8"), `[gpubox.lab]:2222 ${key.line}\n`);
    deepStrictEqual(watched.lookups.at(-1), ["-F", "[gpubox.lab]:2222", "-f", userFile]);
  });

  it("写进去了却找不到：不挡人，回 ok 并带上核对的原话（写的是哪个文件、写完找不到）", async () => {
    const { userFile, ssh, home, temp } = await setup("verify-missing");
    const watched = watchLookups(ssh.run);
    const service = new HostKeyService({ run: watched.run, home, tempRoot: temp });
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    watched.hide(true);
    const result = await service.trust(scan.key.token);
    ok(result.ok, JSON.stringify(result));
    const recheck = result.recheck ?? "";
    ok(recheck.includes(userFile), recheck);
    ok(recheck.includes("did not find it there afterwards"), recheck);
    strictEqual(recheck, notFoundAfterWrite("gpubox", userFile, ""));
    deepStrictEqual(watched.lookups.at(-1), ["-F", "gpubox", "-f", userFile]);
    // 那一行确实写了（只是 ssh-keygen 说找不到）：照实说，不回滚用户的文件
    strictEqual(await readFile(userFile, "utf8"), `gpubox ${key.line}\n`);
  });

  it("核对时 ssh-keygen 跑不起来：照样 ok，原话里附上它的错误", async () => {
    const { userFile, ssh, home, temp } = await setup("verify-spawn");
    let broken = false;
    const run: LocalRunner = async (file, args, timeoutMs) => {
      if (broken && file === "ssh-keygen" && args[0] === "-F") return { code: null, stdout: "", stderr: "", timedOut: false, spawnError: "spawn ssh-keygen ENOENT" };
      return ssh.run(file, args, timeoutMs);
    };
    const service = new HostKeyService({ run, home, tempRoot: temp });
    ssh.present(hostKey("ed25519", root).line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok);
    broken = true;
    deepStrictEqual(await service.trust(scan.key.token), { ok: true, recheck: notFoundAfterWrite("gpubox", userFile, "spawn ssh-keygen ENOENT") });
  });

  it("ssh-keygen 有话（跑不起来 / 报错）：附在原话后面", () => {
    strictEqual(notFoundAfterWrite("gpubox", "/k", "spawn ssh-keygen ENOENT"), "wrote the host key for gpubox to /k, but ssh-keygen -F gpubox -f /k did not find it there afterwards: spawn ssh-keygen ENOENT");
  });

  it("写的时候就出错（known_hosts 的位置是个目录）：failed，原话是那个错误；不再去核对", async () => {
    const { userFile, ssh, home, temp } = await setup("verify-throws");
    const watched = watchLookups(ssh.run);
    const service = new HostKeyService({ run: watched.run, home, tempRoot: temp });
    await mkdir(userFile, { recursive: true });
    ssh.present(hostKey("ed25519", root).line);
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok, JSON.stringify(scan));
    const lookupsBefore = watched.lookups.length;
    const result = await service.trust(scan.key.token);
    ok(!result.ok, JSON.stringify(result));
    strictEqual(result.failure, "failed");
    ok(/EISDIR|illegal operation on a directory/i.test(result.detail), result.detail);
    // 追加之前「本机已经记着别的吗」那一遍照查；追加失败之后不再核对
    strictEqual(watched.lookups.length - lookupsBefore, 1);
  });
});

describe("慢线路上读主机指纹：等连上 15 秒，没读到钥又是超时就再读一次", () => {
  /** 在 fakeSsh 外面包一层：前 failures 次读钥的 ssh 不写钥、回 stderr（扮演线路上丢了） */
  function flaky(inner: LocalRunner, failures: number, stderr: string, code: number | null = 255): { run: LocalRunner; fetches: () => number } {
    let fetches = 0;
    const run: LocalRunner = async (file, args, timeoutMs) => {
      if (file === "ssh" && args[0] !== "-G") {
        fetches += 1;
        if (fetches <= failures) return ok0("", stderr, code);
      }
      return inner(file, args, timeoutMs);
    };
    return { run, fetches: () => fetches };
  }
  const BANNER = "Connection timed out during banner exchange\nConnection to 192.0.2.7 port 22 timed out";

  it("第一次超时、第二次读到：ok，读了两次；参数里等连上是 15 秒", async () => {
    const { ssh, home, temp } = await setup("slow-once");
    const key = hostKey("ed25519", root);
    ssh.present(key.line);
    const wrapped = flaky(ssh.run, 1, BANNER);
    const service = new HostKeyService({ run: wrapped.run, home, tempRoot: temp });
    const scan = await service.scan("dev@gpubox");
    ok(scan.ok, JSON.stringify(scan));
    strictEqual(scan.key.fingerprint, key.fingerprint);
    strictEqual(wrapped.fetches(), 2);
    ok(ssh.fetchArgs().every((args) => args.includes("ConnectTimeout=15")));
  });

  it("两次都超时：failed，原话是 ssh 说的超时；只读两次", async () => {
    const { ssh, home, temp } = await setup("slow-twice");
    ssh.present(hostKey("ed25519", root).line);
    const wrapped = flaky(ssh.run, 9, BANNER);
    const service = new HostKeyService({ run: wrapped.run, home, tempRoot: temp });
    const scan = await service.scan("dev@gpubox");
    ok(!scan.ok);
    strictEqual(scan.failure, "failed");
    ok(scan.detail.includes("banner exchange"), scan.detail);
    strictEqual(wrapped.fetches(), 2);
  });

  it("看门狗到点杀掉的：原话前面补「Orbita 等了多少秒」", async () => {
    const { ssh, home, temp } = await setup("slow-killed");
    ssh.present(hostKey("ed25519", root).line);
    let fetches = 0;
    const run: LocalRunner = async (file, args, timeoutMs) => {
      if (file === "ssh" && args[0] !== "-G") {
        fetches += 1;
        return { code: null, stdout: "", stderr: "", timedOut: true, spawnError: null };
      }
      return ssh.run(file, args, timeoutMs);
    };
    const scan = await new HostKeyService({ run, home, tempRoot: temp }).scan("dev@gpubox");
    ok(!scan.ok);
    strictEqual(scan.detail, "Orbita stopped waiting after 27 s");
    strictEqual(fetches, 2);
  });

  it("不是超时的不重读：没读到钥、ssh 说别的（找不到主机）", async () => {
    const { ssh, home, temp } = await setup("not-timeout");
    ssh.present(hostKey("ed25519", root).line);
    const wrapped = flaky(ssh.run, 9, "ssh: Could not resolve hostname gpubox: Name or service not known");
    const scan = await new HostKeyService({ run: wrapped.run, home, tempRoot: temp }).scan("dev@gpubox");
    ok(!scan.ok);
    strictEqual(wrapped.fetches(), 1);
  });
});

describe("临时 known_hosts 的路径写成 ssh 配置值", () => {
  it("双引号包住（带空格的家目录）；% 写成 %%；Windows 的反斜杠换成正斜杠；含双引号的放不进去", () => {
    strictEqual(sshConfigPath("/tmp/orbita-hostkey-x/known_hosts", "linux"), '"/tmp/orbita-hostkey-x/known_hosts"');
    strictEqual(
      sshConfigPath("C:\\Users\\Alex Lin\\AppData\\Local\\Temp\\orbita-hostkey-x\\known_hosts", "win32"),
      '"C:/Users/Alex Lin/AppData/Local/Temp/orbita-hostkey-x/known_hosts"',
    );
    strictEqual(sshConfigPath("/tmp/100%/known_hosts", "linux"), '"/tmp/100%%/known_hosts"');
    strictEqual(sshConfigPath('/tmp/a"b/known_hosts', "linux"), null);
  });
});

describe("中转站「试一次」读亮出来的主机密钥（offered）", () => {
  it("读出来的那一把的指纹；带端口拆成 -p；不跑 ssh -G、不写本机任何 known_hosts", async () => {
    const dir = join(root, "offered");
    await mkdir(dir, { recursive: true });
    const key = hostKey("ed25519", dir);
    const fake = fakeSsh("");
    fake.present(key.line);
    fake.name("relay.example.net");
    const service = new HostKeyService({ run: fake.run, home: dir, tempRoot: dir });
    const offered = await service.offered("relay.example.net:2222");
    deepStrictEqual(offered, { ok: true, type: "ssh-ed25519", fingerprint: key.fingerprint, key: key.line });
    deepStrictEqual(fake.configArgs(), []);
    deepStrictEqual(fake.fetchArgs()[0]?.slice(-4), ["2222", "--", "relay.example.net", "true"]);
    ok(fake.fetchArgs()[0]?.includes("PasswordAuthentication=no"));
  });

  it("没读到钥：按 ssh 的原话分成拒绝 / 超时 / 解析不了", async () => {
    const dir = join(root, "offered-fail");
    await mkdir(dir, { recursive: true });
    const cases: [string, string][] = [
      ["ssh: connect to host relay.example.net port 2222: Connection refused", "refused"],
      ["ssh: connect to host relay.example.net port 2222: Operation timed out", "timeout"],
      ["ssh: Could not resolve hostname relay.example.net: Name or service not known", "not-found"],
    ];
    for (const [stderr, reason] of cases) {
      const run: LocalRunner = () => Promise.resolve(ok0("", stderr, 255));
      const service = new HostKeyService({ run, home: dir, tempRoot: dir });
      const offered = await service.offered("relay.example.net:2222");
      ok(!offered.ok);
      strictEqual(offered.reason, reason, stderr);
    }
  });
});
