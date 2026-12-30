/**
 * 真的 pty：命令先整段写进去，shell 后起来才读（Orbita 的终端里，shell 的行编辑器起来之前贴进去的就是这样）。
 * 看 ssh 收到的参数是不是整条。ssh 换成替身，只把参数记下来，不连任何地方。
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { childEnv } from "../../../../shared/test-env.test-util.ts";
import { zh } from "../../messages-zh.ts";
import { TERMINAL_LINE_MAX, fitsTerminalLines } from "../terminal/terminal-input.ts";
import { passwordOffRemote, relayPrepareCommand, relayPrepareRemote, relayPrepareScript } from "./relay-prepare.ts";
import { teamAccountCommand, teamAccountScript } from "./team-account.ts";
import { passwordKeyCommand, sshSessionCommand } from "./terminal-command.ts";

/** 等 shell 读完、跑完这一条的时间：压力下也够，只在出错时才等满 */
const SHELL_BUDGET_MS = 60_000;

/**
 * argv：pty 主端、命令文件、要起的 shell（之后的参数）。先把命令（换行换成 \r，同 xterm 的粘贴）、回车、exit 写进主端，
 * 写到写不进为止；这之后才起 shell。之后边读边写剩下的。最后一行打 JSON：起 shell 之前写进去多少、一共多少。
 * reader = none：不起 shell，自己读从端，读到一段时间没有新的为止，打出读到的字节数
 */
const DRIVER = `
import fcntl, json, os, pty, select, subprocess, sys, termios, time
path, deadline_ms, mode = sys.argv[1], int(sys.argv[2]), sys.argv[3]
argv = sys.argv[4:]
data = open(path, "rb").read()
master, slave = pty.openpty()
fcntl.fcntl(master, fcntl.F_SETFL, fcntl.fcntl(master, fcntl.F_GETFL) | os.O_NONBLOCK)
payload = data.replace(b"\\n", b"\\r") + b"\\r" + (b"exit\\r" if mode == "shell" else b"")
sent = 0
def pump():
    global sent
    while sent < len(payload):
        try:
            sent += os.write(master, payload[sent:sent + 512])
        except BlockingIOError:
            return
def drain():
    try:
        while os.read(master, 65536):
            pass
    except (BlockingIOError, OSError):
        pass
pump()
early = sent
end = time.monotonic() + deadline_ms / 1000
if mode == "none":
    got = b""
    fcntl.fcntl(slave, fcntl.F_SETFL, fcntl.fcntl(slave, fcntl.F_GETFL) | os.O_NONBLOCK)
    quiet = time.monotonic() + 1
    while time.monotonic() < min(quiet, end):
        drain()
        try:
            chunk = os.read(slave, 65536)
            got += chunk
            quiet = time.monotonic() + 1
        except BlockingIOError:
            time.sleep(0.02)
    print(json.dumps({"early": early, "sent": sent, "total": len(payload), "got": len(got)}))
    sys.exit(0)
def child():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, preexec_fn=child, close_fds=True)
os.close(slave)
while proc.poll() is None and time.monotonic() < end:
    want = [master] if sent < len(payload) else []
    select.select([master], want, [], 0.1)
    drain()
    pump()
timed_out = proc.poll() is None
if timed_out:
    proc.kill()
proc.wait()
drain()
print(json.dumps({"early": early, "sent": sent, "total": len(payload), "status": proc.returncode, "timedOut": timed_out}))
`;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function which(name: string): string | null {
  const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8", env: childEnv() }).stdout.trim();
  return found === "" ? null : found;
}

const PYTHON = process.platform === "win32" ? null : which("python3");
const SKIP = PYTHON === null ? "要 python3 的 pty（Windows 上没有）" : false;

/** 这台机器上有的交互 shell；bash、zsh 起来时打开自己的行编辑器，sh 一行一行读 */
const SHELLS = (
  [
    ["sh", ["-i"]],
    ["bash", ["--norc", "--noprofile", "-i"]],
    ["zsh", ["-f", "-i"]],
  ] as const
).flatMap(([name, args]) => {
  const path = PYTHON === null ? null : which(name);
  return path === null ? [] : [{ name, argv: [path, ...args] }];
});

interface Report {
  early: number;
  sent: number;
  total: number;
  status: number | null;
  timedOut: boolean;
}

interface Bench {
  root: string;
  run: (command: string, argv: readonly string[]) => { calls: string[][]; report: Report };
}

function bench(): Bench {
  const root = mkdtempSync(join(tmpdir(), "orbita-late-reader-"));
  roots.push(root);
  const ssh = join(root, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nfor a; do printf '%s\\0' "$a"; done >> "$OUT"\nprintf '\\n' >> "$OUT"\n`);
  chmodSync(ssh, 0o755);
  writeFileSync(join(root, "driver.py"), DRIVER);
  return {
    root,
    run: (command, argv) => {
      const out = join(root, `calls-${String(Math.random()).slice(2)}`);
      writeFileSync(out, "");
      const file = join(root, "command.txt");
      writeFileSync(file, command);
      const env = { ...childEnv(), PATH: `${root}:${childEnv().PATH ?? "/usr/bin:/bin"}`, HOME: root, OUT: out, PS1: "$ ", PS2: "> ", TERM: "xterm-256color", ENV: "" };
      const done = spawnSync(PYTHON ?? "python3", [join(root, "driver.py"), file, String(SHELL_BUDGET_MS), "shell", ...argv], { encoding: "utf8", env, timeout: SHELL_BUDGET_MS * 2 });
      strictEqual(done.status, 0, done.stderr);
      const report = JSON.parse(done.stdout.trim().split("\n").at(-1) ?? "{}") as Report;
      const calls = readFileSync(out, "utf8")
        .split("\0\n")
        .filter((line) => line !== "")
        .map((line) => line.split("\0"));
      return { calls, report };
    },
  };
}

const KEY_BODY = Buffer.concat(
  [Buffer.from("ssh-rsa"), Buffer.from([1, 0, 1]), Buffer.alloc(2049, 0x5a)].map((bytes) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  }),
).toString("base64");
const RSA_16K = `ssh-rsa ${KEY_BODY} someone@example-laptop`;
const LOGIN = "alex@192.0.2.20";
const TEAM = "tm-0123456789abcdef";

/** 每一步交给终端的那一条（中文的句子更长），和 ssh 应收到的参数 */
function steps(): { step: string; command: string; args: string[] }[] {
  const off = passwordOffRemote(zh.cloud.passwordOff);
  const prepare = relayPrepareScript({ account: "orbita-relay-account-with-32char", port: 2222, sshPort: 22, publicKey: RSA_16K }, zh.cloud.relayPrepare);
  const team = teamAccountScript({ teamId: TEAM, publicKey: RSA_16K }, zh.cloud.teamAccount.script);
  ok(prepare !== null && team !== null);
  const built = [
    { step: "关密码", command: sshSessionCommand(LOGIN, "posix", off), args: ["-t", "--", LOGIN, off] },
    { step: "配中转站", command: relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 22, prepare, "posix"), args: ["-t", "--", "alex@relay.example.net", relayPrepareRemote(prepare)] },
    { step: "建团队账号", command: teamAccountCommand({ user: "alex", host: "192.0.2.20", port: null }, team, "posix"), args: ["-t", "--", LOGIN, relayPrepareRemote(team)] },
    { step: "放钥匙", command: passwordKeyCommand(LOGIN, RSA_16K, "posix"), args: [] },
    { step: "一行放得下的", command: sshSessionCommand(LOGIN, "posix"), args: ["-t", "--", LOGIN] },
  ];
  return built.map((each) => {
    ok(each.command !== null, each.step);
    return { ...each, command: each.command };
  });
}

describe("shell 后起来才读：每一步的命令整条到 ssh 手里", { skip: SKIP }, () => {
  it("前提：比 Linux 与 macOS 一行的上限都长的一行，读的一方晚起来时到不全（不靠哪个平台的具体数）", () => {
    const b = bench();
    const line = `echo '${"x".repeat(4096 + TERMINAL_LINE_MAX)}'`;
    const file = join(b.root, "long.txt");
    writeFileSync(file, line);
    const done = spawnSync(PYTHON ?? "python3", [join(b.root, "driver.py"), file, String(SHELL_BUDGET_MS), "none"], { encoding: "utf8", env: childEnv(), timeout: SHELL_BUDGET_MS * 2 });
    strictEqual(done.status, 0, done.stderr);
    const report = JSON.parse(done.stdout.trim().split("\n").at(-1) ?? "{}") as { total: number; got: number };
    ok(report.got < report.total, JSON.stringify(report));
  });

  for (const shell of SHELLS) {
    it(`${shell.name}：关密码、配中转站、建团队账号、放钥匙，整段都比 4096 字节长，ssh 收到的一字不差`, () => {
      const b = bench();
      for (const each of steps()) {
        ok(fitsTerminalLines(each.command), each.step);
        const { calls, report } = b.run(each.command, shell.argv);
        strictEqual(report.timedOut, false, `${each.step}: ${JSON.stringify(report)}`);
        strictEqual(calls.length, 1, `${each.step}: ${JSON.stringify(report)}`);
        if (each.args.length > 0) deepStrictEqual(calls[0], each.args, each.step);
        else ok(calls[0]?.at(-1)?.includes(RSA_16K), each.step);
      }
      ok(steps().filter((each) => each.command.length > 4096).length >= 3);
    });
  }
});
