import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { parsePublicKey } from "../../../../shared/remote-setup.ts";
import { authorizeKeyCommand } from "./setup-guide.ts";
import { relayPrepareCommand } from "./relay-prepare.ts";
import { teamAccountCommand } from "./team-account.ts";
import { claudeLoginRemote, passwordKeyCommand, quoteArg, setTerminalOwnKey, shellKindOf, sshSessionCommand } from "./terminal-command.ts";
import { childEnv, noPosixShell } from "../../../../shared/test-env.test-util.ts";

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

/** 真让 sh 读这一行，看 ssh 会收到哪几个参数（把开头的 ssh 换成打印参数） */
function posixArgs(command: string): string[] {
  ok(command.startsWith("ssh "), command);
  const run = spawnSync("sh", ["-c", `set -- ${command.slice(4)}; printf '%s\\0' "$@"`], { encoding: "utf8", env: childEnv() });
  strictEqual(run.status, 0, run.stderr);
  return run.stdout.split("\0").slice(0, -1);
}

describe("终端里跑的 ssh 命令：按 shell 包引号", () => {
  it("shell 的短名：pwsh / powershell 是 PowerShell，cmd 是 cmd，其余是 POSIX；还不知道时按平台", () => {
    strictEqual(shellKindOf("pwsh", "win32"), "powershell");
    strictEqual(shellKindOf("powershell.exe", "win32"), "powershell");
    strictEqual(shellKindOf("cmd", "win32"), "cmd");
    strictEqual(shellKindOf("zsh", "darwin"), "posix");
    strictEqual(shellKindOf("bash", "linux"), "posix");
    strictEqual(shellKindOf("", "win32"), "powershell");
    strictEqual(shellKindOf("", "darwin"), "posix");
  });

  it("一个参数：安全的原样，其余按各自的规矩包；cmd 里包不住的是 null", () => {
    strictEqual(quoteArg("dev@gpu-lab", "posix"), "dev@gpu-lab");
    strictEqual(quoteArg("it's", "posix"), `'it'\\''s'`);
    strictEqual(quoteArg("a b", "powershell"), "'a b'");
    strictEqual(quoteArg("it's", "powershell"), "'it''s'");
    strictEqual(quoteArg("@splat", "powershell"), "'@splat'");
    strictEqual(quoteArg("--", "powershell"), "'--'");
    strictEqual(quoteArg("-t", "powershell"), "-t");
    strictEqual(quoteArg("a,b", "powershell"), "'a,b'");
    strictEqual(quoteArg("it’s ‘x‛ ‚y", "powershell"), "'it’’s ‘‘x‛‛ ‚‚y'");
    strictEqual(quoteArg("a b", "cmd"), '"a b"');
    strictEqual(quoteArg('say "hi"', "cmd"), null);
    strictEqual(quoteArg("%PATH%", "cmd"), null);
    strictEqual(quoteArg("printf '%s'", "cmd"), `"printf '%s'"`);
  });

  it("输密码加公钥：端口拆成 -p，目标在 -- 后面，远端是 authorizeKeyCommand 那一段，POSIX shell 读出来一字不差", { skip: noPosixShell() }, () => {
    const key = edLine("me@laptop");
    const parsed = parsePublicKey(key);
    ok(parsed.ok);
    const command = passwordKeyCommand("dev@10.0.0.5:2201", key, "posix");
    ok(command !== null);
    deepStrictEqual(posixArgs(command), ["-p", "2201", "--", "dev@10.0.0.5", authorizeKeyCommand(parsed)]);
    const plain = passwordKeyCommand("gpu-lab", key, "posix");
    ok(plain !== null);
    deepStrictEqual(posixArgs(plain), ["--", "gpu-lab", authorizeKeyCommand(parsed)]);
  });

  it("PowerShell 与 cmd：远端那一段整个包成一个参数；单引号在 PowerShell 里写两遍", () => {
    const key = edLine();
    const parsed = parsePublicKey(key);
    ok(parsed.ok);
    const remote = authorizeKeyCommand(parsed);
    strictEqual(passwordKeyCommand("dev@host:2201", key, "powershell"), `ssh -p 2201 '--' dev@host '${remote.replace(/'/g, "''")}'`);
    strictEqual(passwordKeyCommand("dev@host", key, "cmd"), `ssh -- dev@host "${remote}"`);
  });

  it("交给 ssh 的参数带双引号、控制字符、末尾的反斜杠，或是空的：哪一种 shell 都不出命令", () => {
    for (const remote of ['echo "hi"', "a\nb", "a\tb", "ls C:\\", ""]) {
      for (const shell of ["posix", "powershell", "cmd"] as const) strictEqual(sshSessionCommand("dev@host", shell, remote), null, `${JSON.stringify(remote)} · ${shell}`);
    }
    strictEqual(sshSessionCommand("dev@host", "posix", "printf '%s\\n' a"), "ssh -t -- dev@host 'printf '\\''%s\\n'\\'' a'");
  });

  it("地址或公钥不合格：不出命令", () => {
    strictEqual(passwordKeyCommand("-oProxyCommand=x", edLine(), "posix"), null);
    strictEqual(passwordKeyCommand("dev@host:99999", edLine(), "posix"), null);
    strictEqual(passwordKeyCommand("dev@host", "not a key", "posix"), null);
    strictEqual(passwordKeyCommand("dev@host", "-----BEGIN OPENSSH PRIVATE KEY-----", "posix"), null);
  });

  it("连上去：-t，端口、目标；要先跑的一段原样作最后一个参数", { skip: noPosixShell() }, () => {
    const shell = sshSessionCommand("dev@10.0.0.5:2201", "posix");
    ok(shell !== null);
    deepStrictEqual(posixArgs(shell), ["-t", "-p", "2201", "--", "dev@10.0.0.5"]);
    const login = sshSessionCommand("dev@host", "posix", claudeLoginRemote("/home/dev/.local/bin/claude", "/home/dev/.claude-work", "/home/dev"));
    ok(login !== null);
    deepStrictEqual(posixArgs(login), ["-t", "--", "dev@host", "CLAUDE_CONFIG_DIR=/home/dev/.claude-work /home/dev/.local/bin/claude"]);
    strictEqual(sshSessionCommand("dev@host", "powershell", "claude"), "ssh -t '--' dev@host claude");
    strictEqual(sshSessionCommand("bad host", "posix"), null);
  });

  it("那边的 Claude Code：默认登录目录不带 CLAUDE_CONFIG_DIR；路径里有空格、引号照样是一个词", { skip: noPosixShell() }, () => {
    strictEqual(claudeLoginRemote("/usr/local/bin/claude", "/home/dev/.claude", "/home/dev"), "/usr/local/bin/claude");
    strictEqual(claudeLoginRemote("/usr/local/bin/claude", null, "/home/dev"), "/usr/local/bin/claude");
    strictEqual(claudeLoginRemote("/opt/my tools/claude", "/srv/it's/.claude", "/home/dev"), `CLAUDE_CONFIG_DIR='/srv/it'\\''s/.claude' '/opt/my tools/claude'`);
    const run = spawnSync("sh", ["-c", `set -- ${claudeLoginRemote("/opt/my tools/claude", "/srv/it's/.claude", null)}; printf '%s\\0' "$@"`], { encoding: "utf8", env: childEnv() });
    deepStrictEqual(run.stdout.split("\0").slice(0, -1), ["CLAUDE_CONFIG_DIR=/srv/it's/.claude", "/opt/my tools/claude"]);
  });

  it("cmd 里有一个参数包不住：整条命令不出，不会少一段地交给终端", () => {
    strictEqual(sshSessionCommand("dev@host", "cmd", 'echo "x"'), null);
    strictEqual(sshSessionCommand("dev@host", "cmd", "100% of 50%"), null);
    strictEqual(sshSessionCommand("dev@host", "cmd", "echo x"), 'ssh -t -- dev@host "echo x"');
  });
});

describe("开发版自己一把钥匙：交给终端的 ssh 也只用它", () => {
  const key = "/Users/b/Library/Application Support/orbita-dev-b/ssh/id_ed25519";
  const identity = ["-i", key, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none"];
  afterEach(() => setTerminalOwnKey(null));

  it("输密码加公钥、连上去：身份那一段在目标之前，带空格的路径是一个参数", { skip: noPosixShell() }, () => {
    setTerminalOwnKey(key);
    const pub = edLine();
    const parsed = parsePublicKey(pub);
    ok(parsed.ok);
    const password = passwordKeyCommand("dev@10.0.0.5:2201", pub, "posix");
    ok(password !== null);
    deepStrictEqual(posixArgs(password), [...identity, "-p", "2201", "--", "dev@10.0.0.5", authorizeKeyCommand(parsed)]);
    const session = sshSessionCommand("dev@host", "posix", "claude");
    ok(session !== null);
    deepStrictEqual(posixArgs(session), ["-t", ...identity, "--", "dev@host", "claude"]);
    strictEqual(sshSessionCommand("dev@host", "powershell"), `ssh -t -i '${key}' -o IdentitiesOnly=yes -o IdentityAgent=none '--' dev@host`);
    strictEqual(sshSessionCommand("dev@host", "cmd"), `ssh -t -i "${key}" -o IdentitiesOnly=yes -o IdentityAgent=none -- dev@host`);
  });

  it("团队账号脚本与中转站准备经同一处，也带上", { skip: noPosixShell() }, () => {
    setTerminalOwnKey(key);
    const team = teamAccountCommand({ user: "root", host: "box", port: null }, "true", "posix");
    ok(team !== null);
    deepStrictEqual(posixArgs(team).slice(0, 7), ["-t", ...identity]);
    const relay = relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 2200, "true", "posix");
    ok(relay !== null);
    deepStrictEqual(posixArgs(relay).slice(0, 7), ["-t", ...identity]);
  });

  it("设回 null：与从没设过一字不差", () => {
    setTerminalOwnKey(key);
    setTerminalOwnKey(null);
    strictEqual(sshSessionCommand("dev@host:2201", "posix"), "ssh -t -p 2201 -- dev@host");
  });
});
