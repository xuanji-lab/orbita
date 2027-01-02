import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { hostKeyFetchArgs, HostKeyService } from "./host-key.ts";
import { lineCheckSshArgs, lineTestArgs, createLineCheckDuplexer } from "./line-check.ts";
import { runLocal, type LocalRunner } from "./local-run.ts";
import { authMethodsArgs } from "./route.ts";
import { buildSshArgs, buildSshStreamArgs, controlSocketPath, createSystemSshExecutor, createSystemSshStreamer } from "./ssh-exec.ts";
import { ensureOwnKey, generatePersonKey, ownKeyPathFor, personPublicKeys, setOwnSshKey, sshIdentityArgs } from "./ssh-identity.ts";
import { inviteSshArgs } from "./invite-redeem.ts";
import { readSource } from "../../shared/source-text.test-util.ts";

const KEY = "/data/Application Support/orbita-dev-b/ssh/id_ed25519";
const IDENTITY = ["-i", KEY, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none"];

/** 身份那一段恰好出现一次，且在目标（--）之前 */
function identityBeforeTarget(args: readonly string[]): void {
  const at = args.indexOf("-i");
  ok(at >= 0, `no -i in ${JSON.stringify(args)}`);
  deepStrictEqual(args.slice(at, at + IDENTITY.length), IDENTITY);
  strictEqual(args.lastIndexOf("-i"), at);
  const dashes = args.indexOf("--");
  ok(dashes < 0 || at < dashes, "identity must come before --");
}

afterEach(() => setOwnSshKey(null));

describe("开关：只有开发版且 ORBITA_DEV_OWN_KEY=1", () => {
  it("打包版不认；没给、不是 1 都是关；开着是 userData/ssh/id_ed25519", () => {
    strictEqual(ownKeyPathFor({ packaged: true, env: { ORBITA_DEV_OWN_KEY: "1" }, userData: "/u" }), null);
    strictEqual(ownKeyPathFor({ packaged: false, env: {}, userData: "/u" }), null);
    strictEqual(ownKeyPathFor({ packaged: false, env: { ORBITA_DEV_OWN_KEY: "true" }, userData: "/u" }), null);
    strictEqual(ownKeyPathFor({ packaged: false, env: { ORBITA_DEV_OWN_KEY: "1" }, userData: "/u" }), join("/u", "ssh", "id_ed25519"));
  });

  it("没设时身份那一段是空的", () => {
    deepStrictEqual(sshIdentityArgs(), []);
    setOwnSshKey(KEY);
    deepStrictEqual(sshIdentityArgs(), IDENTITY);
  });
});

/** 关着时与 39d5e8d7 的输出逐字节相同（数值在那一版上跑出来的） */
describe("关着：参数一字不差", () => {
  it("后台连接、流式连接", () => {
    deepStrictEqual(buildSshArgs("dev@host:2201", "/c/cm-1"), [
      "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-T",
      "-o", "ControlMaster=auto", "-o", "ControlPath=/c/cm-1", "-o", "ControlPersist=60",
      "-p", "2201", "--", "dev@host",
    ]);
    deepStrictEqual(buildSshArgs("dev@host", null, 15), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-T", "--", "dev@host"]);
    deepStrictEqual(buildSshStreamArgs("dev@host", null), [
      "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-T", "--", "dev@host",
    ]);
  });

  it("线路体检与线路测试", () => {
    deepStrictEqual(lineCheckSshArgs("dev@host", null, "echo", ["-o", "HostKeyAlias=x"]), [
      "-o", "StrictHostKeyChecking=yes", "-o", "HostKeyAlias=x",
      "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-T", "--", "dev@host", "echo",
    ]);
    deepStrictEqual(lineTestArgs({ ssh: "dev@relay:2222", host: "relay", kind: "relay", options: ["-o", "HostKeyAlias=x"] }), [
      "-o", "StrictHostKeyChecking=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "HostKeyAlias=x",
      "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-T", "-p", "2222", "--", "dev@relay", "true",
    ]);
  });

  it("读主机密钥、问登录方式", () => {
    deepStrictEqual(hostKeyFetchArgs("dev@host", '"/t/known_hosts"'), [
      "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=accept-new", "-o", 'UserKnownHostsFile="/t/known_hosts"',
      "-o", "HashKnownHosts=no", "-o", "UpdateHostKeys=no", "-o", "CheckHostIP=no", "-o", "ControlMaster=no", "-o", "ControlPath=none",
      "-o", "PubkeyAuthentication=no", "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no", "-o", "HostbasedAuthentication=no",
      "-o", "GSSAPIAuthentication=no", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no",
      "-T", "--", "dev@host", "true",
    ]);
    deepStrictEqual(authMethodsArgs("dev@host:2201"), [
      "-o", "BatchMode=yes", "-o", "PreferredAuthentications=none", "-o", "ConnectTimeout=15", "-o", "ControlMaster=no", "-o", "ControlPath=none",
      "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no", "-T", "-p", "2201", "--", "dev@host", "true",
    ]);
  });

  it("连接复用的 socket 名只哈希地址", () => {
    const expected = createHash("sha256").update("dev@host").digest("hex").slice(0, 16);
    strictEqual(controlSocketPath("dev@host", "/c"), join("/c", `cm-${expected}`));
  });
});

describe("开着：本机起的每一个 ssh 只递自己那一把", () => {
  it("每个参数构造器都带身份那一段，别的选项不动", () => {
    setOwnSshKey(KEY);
    for (const args of [
      buildSshArgs("dev@host:2201", "/c/cm-1"),
      buildSshStreamArgs("dev@host", null),
      lineCheckSshArgs("dev@host", null, "echo"),
      lineTestArgs({ ssh: "dev@relay", host: "relay", kind: "relay" }),
      hostKeyFetchArgs("dev@host", '"/t/known_hosts"'),
      authMethodsArgs("dev@host"),
    ]) {
      identityBeforeTarget(args);
    }
    deepStrictEqual(buildSshArgs("dev@host", null), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-T", ...IDENTITY, "--", "dev@host"]);
  });

  it("ssh -G 也带上：它报出来的配置与真连时一样", async () => {
    setOwnSshKey(KEY);
    const calls: string[][] = [];
    const run: LocalRunner = async (file, args) => {
      if (file === "ssh") calls.push([...args]);
      return { code: 1, stdout: "", stderr: "no", timedOut: false, spawnError: null };
    };
    const service = new HostKeyService({ run, home: "/h" });
    await service.scan("dev@host");
    await service.recorded("dev@host", ["SHA256:x"]);
    strictEqual(calls.length, 2);
    for (const args of calls) {
      strictEqual(args[0], "-G");
      identityBeforeTarget(args);
    }
  });

  it("连接复用的 socket 换一个名字：不借另一个实例开好的连接", () => {
    const off = controlSocketPath("dev@host", "/c");
    setOwnSshKey(KEY);
    const on = controlSocketPath("dev@host", "/c");
    ok(off !== on);
    strictEqual(controlSocketPath("dev@host", "/c", "/other/key") === on, false);
  });

  it("邀请码登记不加这一把：那次只能用临时钥匙认证（别的钥匙认证进去会跑 true、被当成登记成了）", () => {
    setOwnSshKey(KEY);
    const args = inviteSshArgs("dev@host", "/held/key", "linux") ?? [];
    strictEqual(args.includes(KEY), false);
    ok(args.includes("IdentitiesOnly=yes") && args.includes("IdentityAgent=none"));
  });
});

describe("真的起 ssh（PATH 上一个只打印参数的替身）", { skip: process.platform === "win32" }, () => {
  let root = "";
  let savedPath = "";
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "orbita-own-key-stub-"));
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "ssh"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\nexit 255\n");
    await chmod(join(bin, "ssh"), 0o755);
    savedPath = process.env["PATH"] ?? "";
    process.env["PATH"] = `${bin}:${savedPath}`;
  });
  after(async () => {
    process.env["PATH"] = savedPath;
    await rm(root, { recursive: true, force: true });
  });

  const argvOf = (stdout: string): string[] => stdout.split("\n").slice(0, -1);

  it("后台执行器：关着没有身份那一段，开着有", async () => {
    const exec = createSystemSshExecutor({ controlDir: null });
    const off = await exec({ target: "dev@host", command: "true", timeoutMs: 5000 });
    deepStrictEqual(argvOf(off.stdout), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-T", "--", "dev@host", "true"]);
    setOwnSshKey(KEY);
    const on = await exec({ target: "dev@host", command: "true", timeoutMs: 5000 });
    deepStrictEqual(argvOf(on.stdout), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-T", ...IDENTITY, "--", "dev@host", "true"]);
  });

  it("流式连接与线路体检", async () => {
    setOwnSshKey(KEY);
    for (const start of [createSystemSshStreamer({ controlDir: join(root, "cm") }), createLineCheckDuplexer({ controlDir: join(root, "cm") })]) {
      const argv = await new Promise<string[]>((resolve) => {
        const out: string[] = [];
        start({ target: "dev@host", command: "echo", onLine: (line) => out.push(line), onExit: () => resolve(out) });
      });
      identityBeforeTarget(argv);
      strictEqual(argv.at(-1), "echo");
    }
  });
});

describe("自己那一把钥匙", () => {
  let root = "";
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "orbita-own-key-"));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("第一次要用时生成在 userData/ssh 下：目录 700、私钥 600，公钥是给人看、报给互联电脑的那一把", { skip: process.platform === "win32" }, async () => {
    const userData = join(root, "ud-a");
    await mkdir(userData);
    const path = ownKeyPathFor({ packaged: false, env: { ORBITA_DEV_OWN_KEY: "1" }, userData }) ?? "";
    setOwnSshKey(path);
    const home = join(root, "home-a");
    const keys = await personPublicKeys(home);
    strictEqual(keys.length, 1);
    const pub = await readFile(`${path}.pub`, "utf8");
    ok(pub.startsWith(keys[0]?.line ?? "-"), "shown key is the generated one");
    strictEqual((await stat(path)).mode & 0o777, 0o600);
    strictEqual((await stat(join(userData, "ssh"))).mode & 0o777, 0o700);
    deepStrictEqual(await readdir(join(userData, "ssh")), ["id_ed25519", "id_ed25519.pub"]);
    await assertNoDir(join(home, ".ssh"));
    const generated = await generatePersonKey(home);
    ok(generated.ok && generated.key.line === keys[0]?.line, "generate returns the same key");
  });

  it("已有的绝不覆盖；同时几次要用只生成一次", async () => {
    const dir = join(root, "ud-b", "ssh");
    const path = join(dir, "id_ed25519");
    let runs = 0;
    const counting: LocalRunner = async (file, args, timeoutMs) => {
      runs += 1;
      return runLocal(file, args, timeoutMs);
    };
    setOwnSshKey(path);
    const [a, b, c] = await Promise.all([ensureOwnKey(path, counting), ensureOwnKey(path, counting), ensureOwnKey(path, counting)]);
    strictEqual(runs, 1);
    ok(a.ok && b.ok && c.ok && a.key.line === b.key.line && b.key.line === c.key.line);
    const before = await readFile(path);
    setOwnSshKey(path);
    const again = await ensureOwnKey(path, counting);
    strictEqual(runs, 1);
    ok(again.ok && a.ok && again.key.line === a.key.line);
    deepStrictEqual(await readFile(path), before);
  });

  it("生成失败了：下一次要用时再试", async () => {
    const path = join(root, "ud-e", "ssh", "id_ed25519");
    let runs = 0;
    const flaky: LocalRunner = async (file, args, timeoutMs) => {
      runs += 1;
      return runs === 1 ? { code: 1, stdout: "", stderr: "boom", timedOut: false, spawnError: null } : runLocal(file, args, timeoutMs);
    };
    setOwnSshKey(path);
    strictEqual((await ensureOwnKey(path, flaky)).ok, false);
    strictEqual((await ensureOwnKey(path, flaky)).ok, true);
    strictEqual(runs, 2);
  });

  it("只剩私钥没有公钥：不重新生成，报 exists", async () => {
    const dir = join(root, "ud-c", "ssh");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "id_ed25519");
    await writeFile(path, "private", { mode: 0o600 });
    setOwnSshKey(path);
    const made = await ensureOwnKey(path);
    strictEqual(made.ok, false);
    strictEqual(made.ok ? "" : made.failure, "exists");
    strictEqual(await readFile(path, "utf8"), "private");
  });

  it("关着：读的是 ~/.ssh 下默认身份", async () => {
    const home = join(root, "home-d");
    deepStrictEqual(await personPublicKeys(home), []);
  });
});

async function assertNoDir(path: string): Promise<void> {
  const exists = await stat(path).then(
    () => true,
    () => false,
  );
  strictEqual(exists, false, `${path} must not be created`);
}

/**
 * 本机起 ssh 的地方与拼给终端的 ssh 命令全在这张表里，每一处都在上面有测试。
 * 加了新的一处这里就会失败：让它的参数经 sshIdentityArgs（或上面那些构造器）拼，再把它记进来。
 * 不算的：helper.ts（互联电脑上的 Python）与 route-guide.ts（在互联电脑上跑的命令）。
 */
const SSH_SITES: ReadonlyArray<{ file: string; through: string }> = [
  { file: "src/main/remote/ssh-exec.ts", through: "buildSshArgs(" },
  { file: "src/main/remote/ssh-exec.ts", through: "buildSshStreamArgs(" },
  { file: "src/main/remote/line-check.ts", through: "lineCheckSshArgs(" },
  { file: "src/main/remote/line-check.ts", through: "lineTestArgs(" },
  { file: "src/main/remote/host-key.ts", through: "sshIdentityArgs()" },
  { file: "src/main/remote/host-key.ts", through: "hostKeyFetchArgs(" },
  { file: "src/main/remote/host-key.ts", through: "hostKeyFetchArgs(" },
  { file: "src/main/remote/host-key.ts", through: "sshIdentityArgs()" },
  { file: "src/main/remote/route.ts", through: "authMethodsArgs(" },
  // 只用临时钥匙认证，见上面那条测试
  { file: "src/main/remote/invite-redeem.ts", through: "deps.run(\"ssh\", args," },
  { file: "src/renderer/src/features/remote/terminal-command.ts", through: "...target" },
  { file: "src/renderer/src/features/remote/terminal-command.ts", through: "...target" },
];
const NOT_LOCAL = new Set(["src/main/remote/helper.ts", "src/renderer/src/features/remote/route-guide.ts"]);
const SSH_CALL = /[([]\s*["'`]ssh["'`]\s*,|`ssh \$\{/;

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") out.push(...(await sourceFiles(path)));
    } else if (/\.(ts|tsx|mjs)$/.test(entry.name) && !/\.test\.(ts|tsx|mjs)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

describe("没有漏掉的 ssh", () => {
  it("源码里每一处起 ssh / 拼 ssh 命令的地方都在表里，经身份那一段", async () => {
    const repo = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
    const found: Array<{ file: string; line: string }> = [];
    for (const path of await sourceFiles(join(repo, "src"))) {
      const file = relative(repo, path).split("\\").join("/");
      if (NOT_LOCAL.has(file)) continue;
      for (const line of (readSource(path)).split("\n")) {
        if (SSH_CALL.test(line)) found.push({ file, line: line.trim() });
      }
    }
    const left = [...SSH_SITES];
    const unknown: string[] = [];
    for (const site of found) {
      const at = left.findIndex((each) => each.file === site.file && site.line.includes(each.through));
      if (at < 0) unknown.push(`${site.file}: ${site.line}`);
      else left.splice(at, 1);
    }
    deepStrictEqual(unknown, [], "a new ssh call site must build its arguments through sshIdentityArgs and be listed in SSH_SITES");
    deepStrictEqual(left, [], "a listed ssh call site is gone: update SSH_SITES");
  });
});
