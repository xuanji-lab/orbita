/**
 * 真的 pty，字经 runtime 用的同一个 WriteQueue 写进去（写的一方是这里的 Node，pty 由 Python 开，原样转交）：
 * 一种是 shell 后起来才读（行编辑器起来之前贴进去的），一种是提示符出来以后再贴（行编辑器已经在读）。
 * 看 ssh 收到的参数是不是整条。ssh 换成替身，只把参数记下来，不连任何地方。
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { childEnv, noPosixShell, toolPath } from "../../../../shared/test-env.test-util.ts";
import { zh } from "../../messages-zh.ts";
import { TERMINAL_LINE_MAX, fitsTerminalLines } from "../terminal/terminal-input.ts";
import { passwordOffRemote, relayPrepareCommand, relayPrepareRemote, relayPrepareScript } from "./relay-prepare.ts";
import { teamAccountCommand, teamAccountScript } from "./team-account.ts";
import { passwordKeyCommand, sshSessionCommand } from "./terminal-command.ts";
import { WriteQueue } from "../../../../terminal/write-queue.ts";

/** 等 shell 读完、跑完这一条的时间：压力下也够，只在出错时才等满 */
const SHELL_BUDGET_MS = 60_000;

/** 不起 shell：把一行写进主端，写到写不进为止，自己读从端，读到一段时间没有新的为止，打出读到的字节数 */
const UNREAD = `
import fcntl, json, os, pty, sys, time
path, deadline_ms = sys.argv[1], int(sys.argv[2])
payload = open(path, "rb").read() + b"\\r"
master, slave = pty.openpty()
for fd in (master, slave):
    fcntl.fcntl(fd, fcntl.F_SETFL, fcntl.fcntl(fd, fcntl.F_GETFL) | os.O_NONBLOCK)
sent = 0
while sent < len(payload):
    try:
        sent += os.write(master, payload[sent:sent + 512])
    except BlockingIOError:
        break
got = b""
end = time.monotonic() + deadline_ms / 1000
quiet = time.monotonic() + 1
while time.monotonic() < min(quiet, end):
    try:
        while os.read(master, 65536):
            pass
    except (BlockingIOError, OSError):
        pass
    try:
        got += os.read(slave, 65536)
        quiet = time.monotonic() + 1
    except BlockingIOError:
        time.sleep(0.02)
print(json.dumps({"sent": sent, "total": len(payload), "got": len(got)}))
`;

/**
 * argv：报告文件、时限、什么时候起 shell（late = 写的一方收尾、要写的都进了主端以后；ready = 一上来就起）、要起的 shell。
 * stdin 来的字原样写进主端（写不进就留着下次再写），主端出来的原样打到 stdout：写的一方据此知道终端出了输出。
 * 最后把起 shell 之前进了主端多少、一共多少、shell 的退出码写进报告文件
 */
const RELAY = `
import fcntl, json, os, pty, select, subprocess, sys, termios, time
report, deadline_ms, start_when = sys.argv[1], int(sys.argv[2]), sys.argv[3]
argv = sys.argv[4:]
master, slave = pty.openpty()
for fd in (master, 0):
    fcntl.fcntl(fd, fcntl.F_SETFL, fcntl.fcntl(fd, fcntl.F_GETFL) | os.O_NONBLOCK)
pending, eof, sent, early, proc = b"", False, 0, None, None
def child():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
def start():
    global proc, early
    early = sent
    proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, preexec_fn=child, close_fds=True)
    os.close(slave)
if start_when == "ready":
    start()
end = time.monotonic() + deadline_ms / 1000
while time.monotonic() < end and not (proc is not None and proc.poll() is not None):
    readable, writable, _ = select.select([master] + ([] if eof else [0]), [master] if pending else [], [], 0.05)
    if 0 in readable:
        try:
            chunk = os.read(0, 65536)
            if chunk:
                pending += chunk
            else:
                eof = True
        except BlockingIOError:
            pass
    if master in readable:
        try:
            out = os.read(master, 65536)
            if out:
                os.write(1, out)
        except (BlockingIOError, OSError):
            pass
    if pending:
        try:
            n = os.write(master, pending)
            pending, sent = pending[n:], sent + n
        except BlockingIOError:
            if proc is None:
                start()
    if proc is None and eof and not pending:
        start()
timed_out = proc is None or proc.poll() is None
if proc is not None and timed_out:
    proc.kill()
if proc is not None:
    proc.wait()
json.dump({"early": early, "sent": sent, "status": None if proc is None else proc.returncode, "timedOut": timed_out}, open(report, "w"))
`;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PYTHON = noPosixShell() === false ? toolPath("python3") : null;
const SKIP = noPosixShell() || (PYTHON === null ? "要 python3 的 pty" : false);

/** 这台机器上有的交互 shell；bash、zsh 起来时打开自己的行编辑器，sh 一行一行读 */
const SHELLS = (
  [
    ["sh", ["-i"]],
    ["bash", ["--norc", "--noprofile", "-i"]],
    ["dash", ["-i"]],
    ["zsh", ["-f", "-i"]],
  ] as const
).flatMap(([name, args]) => {
  const path = PYTHON === null ? null : toolPath(name);
  return path === null ? [] : [{ name, argv: [path, ...args] }];
});

interface Report {
  early: number | null;
  sent: number;
  status: number | null;
  timedOut: boolean;
}

type StartWhen = "late" | "ready";

interface Bench {
  root: string;
  run: (command: string, argv: readonly string[], when: StartWhen) => Promise<{ calls: string[][]; report: Report; writes: number }>;
}

function bench(): Bench {
  const root = mkdtempSync(join(tmpdir(), "orbita-late-reader-"));
  roots.push(root);
  const ssh = join(root, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nfor a; do printf '%s\\0' "$a"; done >> "$OUT"\nprintf '\\n' >> "$OUT"\n`);
  chmodSync(ssh, 0o755);
  writeFileSync(join(root, "unread.py"), UNREAD);
  writeFileSync(join(root, "relay.py"), RELAY);
  return {
    root,
    run: async (command, argv, when) => {
      const tag = String(Math.random()).slice(2);
      const out = join(root, `calls-${tag}`);
      const reportFile = join(root, `report-${tag}.json`);
      writeFileSync(out, "");
      const env = { ...childEnv(), PATH: `${root}:${childEnv().PATH ?? "/usr/bin:/bin"}`, HOME: root, OUT: out, PS1: "$ ", PS2: "> ", TERM: "xterm-256color", ENV: "" };
      const relay = spawn(PYTHON ?? "python3", [join(root, "relay.py"), reportFile, String(SHELL_BUDGET_MS), when, ...argv], { env, stdio: ["pipe", "pipe", "pipe"] });
      let writes = 0;
      let stderr = "";
      const queue = new WriteQueue((data) => {
        writes += 1;
        relay.stdin.write(data);
      });
      let heard = false;
      let lastOutput = Date.now();
      relay.stdout.on("data", () => {
        heard = true;
        lastOutput = Date.now();
        queue.output();
      });
      relay.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const exited = new Promise<number | null>((resolve) => relay.on("close", (code) => resolve(code)));
      const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
      if (when === "ready") {
        const until = Date.now() + SHELL_BUDGET_MS;
        while ((!heard || Date.now() - lastOutput < 300) && Date.now() < until) await wait(20);
      }
      queue.input(command.replace(/\n/g, "\r"));
      queue.input("\r");
      queue.input("exit\r");
      while (!queue.idle) await wait(10);
      relay.stdin.end();
      const code = await exited;
      queue.drop();
      strictEqual(code, 0, stderr);
      const report = JSON.parse(readFileSync(reportFile, "utf8")) as Report;
      const calls = readFileSync(out, "utf8")
        .split("\0\n")
        .filter((line) => line !== "")
        .map((line) => line.split("\0"));
      return { calls, report, writes };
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
    const done = spawnSync(PYTHON ?? "python3", [join(b.root, "unread.py"), file, String(SHELL_BUDGET_MS)], { encoding: "utf8", env: childEnv(), timeout: SHELL_BUDGET_MS * 2 });
    strictEqual(done.status, 0, done.stderr);
    const report = JSON.parse(done.stdout.trim().split("\n").at(-1) ?? "{}") as { total: number; got: number };
    ok(report.got < report.total, JSON.stringify(report));
  });

  for (const shell of SHELLS) {
    for (const [when, label] of [
      ["late", "shell 后起来才读"],
      ["ready", "提示符出来以后再贴"],
    ] as const) {
      it(`${shell.name} · ${label}：关密码、配中转站、建团队账号、放钥匙，整段都比 4096 字节长，经写队列一块块进去，ssh 收到的一字不差`, async () => {
        const b = bench();
        for (const each of steps()) {
          ok(fitsTerminalLines(each.command), each.step);
          const { calls, report, writes } = await b.run(each.command, shell.argv, when);
          strictEqual(report.timedOut, false, `${each.step}: ${JSON.stringify(report)}`);
          strictEqual(calls.length, 1, `${each.step}: ${JSON.stringify(report)}`);
          if (each.args.length > 0) deepStrictEqual(calls[0], each.args, each.step);
          else ok(calls[0]?.at(-1)?.includes(RSA_16K), each.step);
          if (each.command.length > 4096) ok(writes > 8, `${each.step}：只写了 ${String(writes)} 次`);
          if (when === "late") strictEqual(report.early, report.sent, `${each.step}：shell 起来之前没全进去 ${JSON.stringify(report)}`);
          else strictEqual(report.early, 0);
        }
        ok(steps().filter((each) => each.command.length > 4096).length >= 3);
      });
    }
  }
});
