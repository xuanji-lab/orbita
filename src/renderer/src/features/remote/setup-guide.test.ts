import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parsePublicKey, type CloudProbe, type PublicKeyParse } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  addressProblemOf,
  authorizeKeyCommand,
  connectStepOf,
  createGate,
  defaultComputerName,
  existingComputerOf,
  hostKeyStepOf,
  keySummary,
  copyText,
  isServerHost,
  portHintOf,
  RETENTION_DAYS,
  retentionCommand,
  retentionNoticeOf,
  stuckDetailOf,
  timeoutKindOf,
  nextStepOf,
  hostKeyActionsOf,
  hostKeyPlanOf,
} from "./setup-guide.ts";
import { readInvitation } from "../../../../shared/invitation.ts";

type ValidPublicKey = Extract<PublicKeyParse, { ok: true }>;

function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function edLine(comment = ""): string {
  const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  const body = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(der.subarray(der.length - 32))]).toString("base64");
  return comment === "" ? `ssh-ed25519 ${body}` : `ssh-ed25519 ${body} ${comment}`;
}

function valid(text: string): ValidPublicKey {
  const parsed = parsePublicKey(text);
  if (!parsed.ok) throw new Error(`not a key: ${parsed.problem}`);
  return parsed;
}

describe("加公钥的命令（POSIX）", () => {
  it("加公钥的命令：建 ~/.ssh 与 authorized_keys、按「类型 本体」查重、补换行；不含双引号与 $", () => {
    const line = edLine("alex@laptop");
    const [type, body] = line.split(" ");
    const command = authorizeKeyCommand(valid(line));
    strictEqual(
      command,
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && " +
        `{ grep -v '^[[:space:]]*#' ~/.ssh/authorized_keys | grep -qF -- '${type} ${body}' || { if tail -c1 ~/.ssh/authorized_keys | grep -q .; then echo >> ~/.ssh/authorized_keys; fi; ` +
        `printf '%s\\n' '${line}' >> ~/.ssh/authorized_keys; }; }`,
    );
    ok(!command.includes('"') && !command.includes("$") && !command.includes("`"));
  });

  it("恶意注释贴进来：注释整段丢掉，命令里只有密钥本身", () => {
    const clean = edLine();
    for (const comment of ["x'; rm -rf ~; echo '", "$(reboot)", "`id`", "a;b", "a && b", "a|b", "‘q’"]) {
      const command = authorizeKeyCommand(valid(`${clean} ${comment}`));
      ok(!command.includes(comment), comment);
      ok(command.includes(`'${clean}'`), comment);
    }
  });

  // 本机 sh、假 HOME，不连任何服务器
  it("在假 HOME 里跑：权限 700 / 600、跑两遍只有一行、旧文件末尾缺换行时补上", { skip: process.platform === "win32" }, () => {
    const home = mkdtempSync(join(tmpdir(), "orbita-authkeys-test-"));
    try {
      const first = edLine("first@box");
      const second = edLine("second@box");
      const run = (line: string): void => {
        execFileSync("sh", ["-c", authorizeKeyCommand(valid(line))], { env: { PATH: process.env["PATH"] ?? "", HOME: home } });
      };
      run(first);
      strictEqual(statSync(join(home, ".ssh")).mode & 0o777, 0o700);
      strictEqual(statSync(join(home, ".ssh", "authorized_keys")).mode & 0o777, 0o600);
      run(first);
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `${first}\n`);
      run(first.replace("first@box", "renamed"));
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `${first}\n`);
      // 别人手改过、末尾没换行
      writeFileSync(join(home, ".ssh", "authorized_keys"), first);
      run(second);
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `${first}\n${second}\n`);
      // 被注释掉的（服务器主人收回过）不算已有
      const third = edLine("pat@laptop");
      writeFileSync(join(home, ".ssh", "authorized_keys"), `# ${third}\n  # ${third}\n`);
      run(third);
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `# ${third}\n  # ${third}\n${third}\n`);
      writeFileSync(join(home, ".ssh", "authorized_keys"), `no-pty ${third}\n`);
      run(third);
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `no-pty ${third}\n`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("卡上要不要提示会话保留天数", () => {
  it("默认（30）与一年以内提示；一年及以上不提示；读不出给中性的一句", () => {
    deepStrictEqual(retentionNoticeOf("default"), { kind: "short", days: 30, isDefault: true });
    deepStrictEqual(retentionNoticeOf(1), { kind: "short", days: 1, isDefault: false });
    deepStrictEqual(retentionNoticeOf(364), { kind: "short", days: 364, isDefault: false });
    strictEqual(retentionNoticeOf(365), null);
    strictEqual(retentionNoticeOf(3650), null);
    deepStrictEqual(retentionNoticeOf("unknown"), { kind: "unknown" });
  });
});

describe("会话保留天数的命令（在服务器上，python3）", () => {
  it("引导里与探测到家目录下 .claude 时写 ~/.claude；别的目录写绝对路径；不安全的路径不出命令", () => {
    const home = retentionCommand("default");
    ok(home !== null && home.startsWith("python3 -c '") && home.endsWith("' ~/.claude"));
    strictEqual(retentionCommand({ dir: "/home/team/.claude", home: "/home/team" }), home);
    strictEqual(retentionCommand({ dir: "/home/team/.claude", home: "/home/team/" }), home);
    ok(retentionCommand({ dir: "/srv/claude-team/cfg", home: "/home/team" })?.endsWith("' /srv/claude-team/cfg"));
    for (const bad of ["/srv/claude team", "/srv/x'y", "/srv/$(id)", "/srv/a;b", "relative/dir", "~/x", "/srv/\u00e9", "/srv/a\nb", "/srv/`id`", ""]) {
      strictEqual(retentionCommand({ dir: bad, home: "/home/team" }), null, bad);
    }
  });

  it("那段 python 里没有单引号（整段在 sh 单引号里）", () => {
    const command = retentionCommand("default") ?? "";
    const inner = command.slice("python3 -c '".length, -"' ~/.claude".length);
    ok(!inner.includes("'"));
    strictEqual(RETENTION_DAYS, 3650);
  });

  // 假 HOME，不碰真实 ~/.claude
  const pythonOk = process.platform !== "win32" && spawnSync("python3", ["-c", "pass"]).status === 0;
  it("在假 HOME 里跑：建目录与文件、保留别的键与权限、坏文件一字不动、软链不跟、跑两遍一样、跟随别的登录目录", { skip: !pythonOk }, () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-retention-test-"));
    try {
      const home = join(root, "home");
      mkdirSync(home);
      const claude = join(home, ".claude");
      const settings = join(claude, "settings.json");
      const run = (command: string | null): { status: number | null; stdout: string; stderr: string } => {
        ok(command !== null);
        const result = spawnSync("sh", ["-c", `umask 022; ${command}`], { env: { PATH: process.env["PATH"] ?? "", HOME: home }, encoding: "utf8" });
        return { status: result.status, stdout: result.stdout, stderr: result.stderr };
      };
      const command = retentionCommand("default");
      const leftovers = (dir: string): string[] => readdirSync(dir).filter((name) => name.startsWith(".settings.json."));

      strictEqual(run(command).status, 0);
      deepStrictEqual(JSON.parse(readFileSync(settings, "utf8")), { cleanupPeriodDays: 3650 });
      strictEqual(statSync(settings).mode & 0o777, 0o644);

      writeFileSync(settings, JSON.stringify({ theme: "dark", cleanupPeriodDays: 30, permissions: { allow: ["Bash(ls:*)"] }, "名字": "值" }));
      chmodSync(settings, 0o600);
      strictEqual(run(command).status, 0);
      const after = JSON.parse(readFileSync(settings, "utf8")) as Record<string, unknown>;
      deepStrictEqual(after, { theme: "dark", cleanupPeriodDays: 3650, permissions: { allow: ["Bash(ls:*)"] }, "名字": "值" });
      deepStrictEqual(Object.keys(after), ["theme", "cleanupPeriodDays", "permissions", "名字"]);
      strictEqual(statSync(settings).mode & 0o777, 0o600);
      deepStrictEqual(leftovers(claude), []);

      const before = statSync(settings).mtimeMs;
      const content = readFileSync(settings);
      const again = run(command);
      strictEqual(again.status, 0);
      ok(again.stdout.startsWith("already 3650"), again.stdout);
      deepStrictEqual(readFileSync(settings), content);
      strictEqual(statSync(settings).mtimeMs, before);

      for (const bad of ["{\"theme\": \"dark\",", "[1, 2]", "\"30\"", "", "\u00ff\u00fe"]) {
        writeFileSync(settings, bad, "latin1");
        const raw = readFileSync(settings);
        const result = run(command);
        ok(result.status !== 0 && result.status !== null, bad);
        deepStrictEqual(readFileSync(settings), raw, bad);
        strictEqual(result.stderr.trim().split("\n").length, 1, result.stderr);
        ok(result.stderr.startsWith("not changed: "), result.stderr);
        deepStrictEqual(leftovers(claude), []);
      }

      rmSync(settings);
      const real = join(root, "dotfiles-settings.json");
      writeFileSync(real, JSON.stringify({ theme: "light" }));
      symlinkSync(real, settings);
      const linked = run(command);
      ok(linked.status !== 0 && linked.stderr.includes("is a symlink"), linked.stderr);
      ok(lstatSync(settings).isSymbolicLink());
      strictEqual(readlinkSync(settings), real);
      strictEqual(readFileSync(real, "utf8"), JSON.stringify({ theme: "light" }));

      rmSync(settings);
      mkdirSync(settings);
      ok(run(command).status !== 0);
      ok(statSync(settings).isDirectory());

      rmSync(settings, { recursive: true });
      const custom = join(root, "srv", "claude-team");
      const customCommand = retentionCommand({ dir: custom, home });
      strictEqual(run(customCommand).status, 0);
      deepStrictEqual(JSON.parse(readFileSync(join(custom, "settings.json"), "utf8")), { cleanupPeriodDays: 3650 });
      deepStrictEqual(readdirSync(claude), []);

      strictEqual(retentionCommand({ dir: join(root, "with space"), home }), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("复制按钮", () => {
  it("剪贴板写进去了 = copied；写入被拒 = failed（不假装复制成功）", async () => {
    const written: string[] = [];
    strictEqual(
      await copyText(async (text) => {
        written.push(text);
      }, "ssh-keygen -t ed25519"),
      "copied",
    );
    deepStrictEqual(written, ["ssh-keygen -t ed25519"]);
    strictEqual(await copyText(() => Promise.reject(new DOMException("Document is not focused.", "NotAllowedError")), "x"), "failed");
    strictEqual(
      await copyText(() => {
        throw new Error("同步抛出");
      }, "x"),
      "failed",
    );
  });
});

const reachable = (extra: Partial<Extract<CloudProbe, { reachable: true }>> = {}): CloudProbe => ({
  reachable: true,
  me: null,
  people: [],
  home: "/home/dev",
  claudePath: "/home/dev/.local/bin/claude",
  python3: true,
  os: "linux",
  loginDirs: [{ dir: "/home/dev/.claude", state: "usable", expiresAt: null }],
  loginDir: { dir: "/home/dev/.claude", state: "usable", expiresAt: null },
  ...extra,
});

describe("添加互联电脑：连一次之后的下一步（2026-12-21）", () => {
  it("连不上：不接受钥 → 公钥；第一次连 → 指纹；钥变了 → 单独一步；其余照原因", () => {
    const off = (reason: Extract<CloudProbe, { reachable: false }>["reason"]): CloudProbe => ({ reachable: false, reason, detail: "" });
    deepStrictEqual(connectStepOf(off("no-key")), { kind: "key" });
    deepStrictEqual(connectStepOf(off("host-key")), { kind: "host-key" });
    deepStrictEqual(connectStepOf(off("host-key-changed")), { kind: "host-key-changed" });
    deepStrictEqual(connectStepOf(off("timeout")), { kind: "unreachable", reason: "timeout" });
    deepStrictEqual(connectStepOf(off("not-found")), { kind: "unreachable", reason: "not-found" });
  });
  it("连上了：没有 python3 停下；缺 Claude Code、登录过期、看不出登录说一句但不挡；都好就是 ready", () => {
    deepStrictEqual(connectStepOf(reachable({ python3: false, claudePath: null })), { kind: "python3", mac: false });
    // /usr/bin/python3 是没装命令行工具时的空壳
    deepStrictEqual(connectStepOf(reachable({ python3: false, os: "macos" })), { kind: "python3", mac: true });
    deepStrictEqual(connectStepOf(reachable({ claudePath: null })), { kind: "ready", note: "claude" });
    const expired = { dir: "/home/dev/.claude", state: "expired" as const, expiresAt: 1 };
    deepStrictEqual(connectStepOf(reachable({ loginDirs: [expired], loginDir: null })), { kind: "ready", note: "login-expired" });
    deepStrictEqual(connectStepOf(reachable({ loginDirs: [], loginDir: null })), { kind: "ready", note: "login-unknown" });
    deepStrictEqual(connectStepOf(reachable()), { kind: "ready", note: null });
  });
});

describe("从 SSH 地址推默认的显示名", () => {
  it("主机名取第一段，IP 原样，不带用户；重名加 -2、-3；不超过 40 个字符", () => {
    strictEqual(defaultComputerName("dev@gpubox.lab.example", []), "gpubox");
    strictEqual(defaultComputerName("labbox", []), "labbox");
    strictEqual(defaultComputerName("dev@100.64.0.10", []), "100.64.0.10");
    strictEqual(defaultComputerName("fe80::1%eth0", []), "fe80::1%eth0");
    strictEqual(defaultComputerName("dev@gpubox", ["gpubox"]), "gpubox-2");
    strictEqual(defaultComputerName("dev@gpubox", ["gpubox", "gpubox-2"]), "gpubox-3");
    const long = "a".repeat(60);
    strictEqual(defaultComputerName(long, []).length, 40);
    strictEqual(defaultComputerName(long, ["a".repeat(40)]), `${"a".repeat(38)}-2`);
  });
});

describe("地址带端口（2026-12-24）", () => {
  it("地址框下面那句：端口写坏了是 port（host: / :0 / :70000 / :22a / :-1），方括号是 ipv6-port，其余老规矩 invalid；合格的、空的不说", () => {
    for (const bad of ["gpubox:", "gpubox:0", "gpubox:70000", "dev@gpubox:22a", "gpubox:-1"]) strictEqual(addressProblemOf(bad), "port", bad);
    strictEqual(addressProblemOf("[::1]:22"), "ipv6-port");
    strictEqual(addressProblemOf("dev@[fe80::1]:2201"), "ipv6-port");
    for (const bad of ["a b", "gpubox;id", "a@b@c", " "]) strictEqual(addressProblemOf(bad), "invalid", bad);
    for (const good of ["", "dev@gpubox", "gpubox", "dev@gpubox:2201", "10.0.0.5:2201", "fe80::1", "dev@fe80::1%en0"]) strictEqual(addressProblemOf(good), null, good);
    strictEqual(addressProblemOf("labbox:2201", { serverHost: true }), null);
    strictEqual(addressProblemOf("dev@labbox", { serverHost: true }), "invalid");
    strictEqual(addressProblemOf("labbox:0", { serverHost: true }), "port");
    strictEqual(addressProblemOf("lab\u2019box", { serverHost: true }), "invalid");
  });

  it("已经添加过：端口 22 与不写算同一台（两个方向都认）；别的端口、别的用户是另一台", () => {
    const computers = [
      { id: "a", ssh: "dev@gpubox" },
      { id: "b", ssh: "ops@labbox:22" },
      { id: "c", ssh: "dev@fwd:2201" },
    ];
    strictEqual(existingComputerOf(computers, "dev@gpubox:22")?.id, "a");
    strictEqual(existingComputerOf(computers, "dev@gpubox")?.id, "a");
    strictEqual(existingComputerOf(computers, "ops@labbox")?.id, "b");
    strictEqual(existingComputerOf(computers, "dev@fwd:2201")?.id, "c");
    strictEqual(existingComputerOf(computers, "dev@gpubox:2201"), undefined);
    strictEqual(existingComputerOf(computers, "dev@fwd"), undefined);
    strictEqual(existingComputerOf(computers, "dev@fwd:2202"), undefined);
    strictEqual(existingComputerOf(computers, "root@gpubox"), undefined);
  });

  it("默认显示名不算端口：dev@gpubox.lab:2201 → gpubox，IP 带端口 → IP；照常去重", () => {
    strictEqual(defaultComputerName("dev@gpubox.lab.example:2201", []), "gpubox");
    strictEqual(defaultComputerName("10.0.0.5:2201", []), "10.0.0.5");
    strictEqual(defaultComputerName("dev@gpubox:2201", ["gpubox"]), "gpubox-2");
    strictEqual(defaultComputerName("dev@gpubox:2201", ["gpubox", "gpubox-2"]), "gpubox-3");
    strictEqual(defaultComputerName("dev@fe80::1", []), "fe80::1");
  });

  it("连不上时补「核对端口」：只在写了非 22 的端口、且是拒绝或根本没连到的超时；连到了只是慢、找不到主机、没写端口都不补", () => {
    const tcp = "ssh: connect to host gpubox port 2201: Operation timed out";
    const slow = "Connection timed out during banner exchange\nConnection to gpubox port 2201 timed out";
    strictEqual(portHintOf("dev@gpubox:2201", "refused", "ssh: connect to host gpubox port 2201: Connection refused"), 2201);
    strictEqual(portHintOf("dev@gpubox:2201", "timeout", tcp), 2201);
    strictEqual(portHintOf("dev@gpubox:2201", "timeout", slow), null);
    strictEqual(portHintOf("dev@gpubox:2201", "not-found", ""), null);
    strictEqual(portHintOf("dev@gpubox:2201", "no-key", ""), null);
    strictEqual(portHintOf("dev@gpubox", "refused", ""), null);
    strictEqual(portHintOf("dev@gpubox:22", "refused", ""), null);
  });
});

describe("邀请同事：确认里写明的类型与注释", () => {
  it("ED25519 带注释、RSA 不带注释", () => {
    deepStrictEqual(keySummary(valid(edLine("sam@laptop"))), { type: "ED25519", comment: "sam@laptop" });
    deepStrictEqual(keySummary(valid(edLine("Sam Lee laptop"))), { type: "ED25519", comment: "Sam Lee laptop" });
    deepStrictEqual(keySummary(valid(edLine())), { type: "ED25519", comment: null });
  });
});

describe("确认过指纹、接着连还报第一次连：不再显示同一屏指纹", () => {
  it("同一个地址确认过 → stuck；没确认过、确认的是别的地址 → confirm", () => {
    strictEqual(hostKeyStepOf("dev@gpubox", null), "confirm");
    strictEqual(hostKeyStepOf("dev@gpubox", { ssh: "dev@gpubox", recheck: null }), "stuck");
    strictEqual(hostKeyStepOf("dev@gpubox", { ssh: "dev@gpubox", recheck: "wrote … did not find it there afterwards" }), "stuck");
    strictEqual(hostKeyStepOf("dev@gpubox", { ssh: "dev@other", recheck: null }), "confirm");
  });
  it("原话：核对没找到时两段都在（核对的在前：写的哪个文件、按什么名字找的），核对找到了只有 ssh 的那段", () => {
    const ssh = "No ED25519 host key is known for gpubox and you have requested strict checking.\nHost key verification failed.";
    const recheck = "wrote the host key for gpubox to /home/dev/.ssh/known_hosts, but ssh-keygen -F gpubox -f /home/dev/.ssh/known_hosts did not find it there afterwards";
    strictEqual(stuckDetailOf(ssh, { ssh: "dev@gpubox", recheck: null }), ssh);
    const both = stuckDetailOf(ssh, { ssh: "dev@gpubox", recheck });
    strictEqual(both, `${recheck}\n\n${ssh}`);
    ok(both.includes("/home/dev/.ssh/known_hosts") && both.includes("-F gpubox") && both.includes("Host key verification failed."));
  });
});

describe("「一致，继续连接」同一拍点两下只记一次", () => {
  it("拿到之后、放开之前，再拿一律不给；放开之后又能拿", () => {
    const gate = createGate();
    let calls = 0;
    const click = (): void => {
      if (!gate.take()) return;
      calls += 1;
    };
    click();
    click();
    strictEqual(calls, 1);
    gate.release();
    click();
    strictEqual(calls, 2);
    strictEqual(createGate().take(), true);
  });
});

describe("超时分两种：连到了但没答完 / 根本没连到", () => {
  it("交换版本串时超时（用户那台机器上的原话）、读包超时、看门狗到点：slow", () => {
    strictEqual(timeoutKindOf("Connection timed out during banner exchange\nConnection to 192.0.2.7 port 22 timed out"), "slow");
    strictEqual(timeoutKindOf("Connection to 192.0.2.7 port 22 timed out"), "slow");
    strictEqual(timeoutKindOf("kex_exchange_identification: read: Connection timed out"), "slow");
    strictEqual(timeoutKindOf("ssh_dispatch_run_fatal: Connection to 192.0.2.7 port 22: Operation timed out"), "slow");
    strictEqual(timeoutKindOf("Timeout, server gpubox not responding."), "slow");
    strictEqual(timeoutKindOf("Orbita stopped waiting after 27 s"), "slow");
    // 不跟 Connection to … timed out
    strictEqual(timeoutKindOf("Connection timed out during banner exchange"), "slow");
  });
  it("TCP 连接超时、没有路由、网络不通：unreached；不是超时的原话：null", () => {
    strictEqual(timeoutKindOf("ssh: connect to host gpu-lab port 22: Operation timed out"), "unreached");
    strictEqual(timeoutKindOf("ssh: connect to host gpu-lab port 22: Connection timed out"), "unreached");
    strictEqual(timeoutKindOf("ssh: connect to host gpu-lab port 22: No route to host"), "unreached");
    strictEqual(timeoutKindOf("Host key verification failed."), null);
    strictEqual(timeoutKindOf(""), null);
  });
});

describe("连不上时的下一步：不再说这台的名字或地址（标题或卡头已经点了名）", () => {
  const tcp = "ssh: connect to host gpu-lab port 22: Operation timed out";
  const slow = "Connection timed out during banner exchange\nConnection to gpu-lab port 22 timed out";

  it("超时分两种：没连到说看看开着没有，连到了但慢说再试一次", () => {
    strictEqual(nextStepOf(zh.cloud, "timeout", tcp), zh.cloud.next.timeout(false));
    strictEqual(nextStepOf(zh.cloud, "timeout", slow), zh.cloud.next.timeout(true));
    ok(nextStepOf(zh.cloud, "timeout", tcp).startsWith("看看那台互联电脑开着没有"));
    strictEqual(nextStepOf(en.cloud, "timeout", slow), en.cloud.next.timeout(true));
  });

  it("别的原因照表取；句子里没有地址", () => {
    for (const table of [zh, en]) {
      for (const reason of ["no-key", "host-key", "host-key-changed", "not-found", "refused", "unknown"] as const) {
        strictEqual(nextStepOf(table.cloud, reason, ""), table.cloud.next[reason]);
      }
      for (const reason of ["no-key", "host-key", "host-key-changed", "not-found", "refused", "unknown", "timeout"] as const) {
        const said = `${table.cloud.reason[reason]("dev@gpu-lab")} ${nextStepOf(table.cloud, reason, tcp)}`;
        ok(!said.includes("gpu-lab"), said);
      }
    }
  });
});

describe("第 2 步（主机指纹）：没有可比的就一句话加「继续」；对不上、变了一律拦下", () => {
  const FP = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";

  it("邀请里有读得出的指纹：Orbita 自己比，不请人看", () => {
    deepStrictEqual(hostKeyPlanOf("host-key", [FP], true), { kind: "auto-check" });
    deepStrictEqual(hostKeyPlanOf("host-key", [FP], false), { kind: "auto-check" });
  });

  it("手填地址第一次连：一句「没有邀请可以核对」；邀请里没带或读不出指纹：一句「邀请里没有」", () => {
    deepStrictEqual(hostKeyPlanOf("host-key", [], false), { kind: "continue", why: "no-invitation" });
    deepStrictEqual(hostKeyPlanOf("host-key", [], true), { kind: "continue", why: "invitation-none" });
    const unreadable = readInvitation("名称：gpubox\n地址：dev@gpubox\n主机指纹：SHA256:坏了");
    ok(unreadable.kind === "ok");
    deepStrictEqual(unreadable.kind === "ok" ? hostKeyPlanOf("host-key", unreadable.fingerprints, true) : null, { kind: "continue", why: "invitation-none" });
  });

  it("主机密钥变了：不管邀请里写了什么都拦下", () => {
    for (const expected of [[], [FP]]) for (const invited of [true, false]) deepStrictEqual(hostKeyPlanOf("host-key-changed", expected, invited), { kind: "blocked" });
  });

  it("按钮：继续是唯一的主按钮、显示指纹是安静的；变了和对不上那两屏没有任何继续的路", () => {
    deepStrictEqual(hostKeyActionsOf("continue", false), [
      { id: "continue", primary: true },
      { id: "show-fingerprint", primary: false },
    ]);
    deepStrictEqual(hostKeyActionsOf("changed", true), []);
    deepStrictEqual(hostKeyActionsOf("changed", false), []);
    deepStrictEqual(hostKeyActionsOf("mismatch", true), [{ id: "repaste", primary: false }]);
    deepStrictEqual(hostKeyActionsOf("mismatch", false), []);
    deepStrictEqual(hostKeyActionsOf("retry", false), [{ id: "retry", primary: false }]);
  });

  it("界面照这些走：变了那一屏不调记下指纹；添加时把邀请里的指纹交给第 2 步", () => {
    const help = readFileSync(new URL("./ConnectHelp.tsx", import.meta.url), "utf8");
    const changed = help.slice(help.indexOf("function ChangedHostKey("), help.indexOf("function portHint("));
    doesNotMatch(changed, /hostKeyTrust|onTrusted|onConfirmed/);
    ok(changed.includes('hostKeyActionsOf("changed"'));
    const mismatch = help.slice(help.indexOf("export function HostKeyMismatch("), help.indexOf("/**\n * onTrusted"));
    doesNotMatch(mismatch, /hostKeyTrust|onTrusted/);
    ok(help.includes('hostKeyPlanOf("host-key", props.expected ?? [], props.invited === true)'));
    const join = readFileSync(new URL("./JoinCloudComputer.tsx", import.meta.url), "utf8");
    ok(join.includes("expected={target.fingerprints}") && join.includes("invited={target.invited}"));
  });

  it("那一句话：第一次连、没有可比的；不再请人去问对方指纹应该是什么", () => {
    for (const table of [zh, en]) {
      const all = JSON.stringify(table.cloud.connect, (_key, value: unknown) => (typeof value === "function" ? String(value) : value));
      doesNotMatch(all, /ask them what it should be|问对方它应该是什么|一致再继续|It matches, continue/);
    }
    strictEqual(zh.cloud.connect.hostKeyTrust, "继续");
    strictEqual(en.cloud.connect.hostKeyTrust, "Continue");
  });
});

