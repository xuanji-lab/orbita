/**
 * 真的 pty：交给终端的那一行（renderer 的 stagedInputBytesOf 拼，同 TerminalView；写参数的文件在这里写进一个带空格的目录，
 * 主进程那边怎么写见 src/main/terminal/staged-input.test.ts），
 * 在三个时刻写进去——shell 还没起来、提示符出来以后、前台有一个不读 tty 的活在跑（跑完 shell 才读）。
 * 写法同 node-pty：一次写下去，写不进的留着、能写再写。ssh 换成替身，只把参数记下来，不连任何地方。
 * 看 ssh 收到的参数与该收到的一字不差、只调了一次，写参数的那个文件用完就没了。每一格打一行结果。
 *
 * 单独跑：node --test --experimental-test-module-mocks src/renderer/src/features/remote/terminal-late-reader.test.ts
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parsePublicKey } from "../../../../shared/remote-setup.ts";
import { childEnv, noPosixShell, toolPath } from "../../../../shared/test-env.test-util.ts";
import { zh } from "../../messages-zh.ts";
import { TERMINAL_LINE_MAX, stagedInputBytesOf } from "../terminal/terminal-input.ts";
import { passwordOffRemote, relayPrepareCommand, relayPrepareRemote, relayPrepareScript } from "./relay-prepare.ts";
import { authorizeKeyCommand } from "./setup-guide.ts";
import { teamAccountCommand, teamAccountScript } from "./team-account.ts";
import { passwordKeyCommand, sshSessionCommand } from "./terminal-command.ts";

/** 一格（起 shell、写、等它跑完）的时限：压力下也够，只在出错时才等满 */
const SHELL_BUDGET_MS = 60_000;

/**
 * 假定的 tty：shell 还没在读时一次至多收下约 1 KB（macOS 量到 1022 字节；Linux 更多）。
 * 交给终端的整段在它之下，不靠这台机器上量出来的数
 */
const TTY_TAKES_AT_LEAST = 1022;

/**
 * argv：要写的字、时限、时刻（late / ready / job）、要起的 shell（之后的参数）。
 * late：先把字写进主端，再起 shell。ready：起 shell，让它打一个记号，看到记号就写。
 * job：同 ready，再让它跑一个不读 tty 的活（打一个记号、睡一秒），看到那个记号就写。
 * 写法同 node-pty：写不进的留着，能写再写。shell 退出或到时限为止；到时限就杀掉整个进程组。最后一行打 JSON
 */
const DRIVER = `
import fcntl, json, os, pty, select, signal, subprocess, sys, termios, time
path, deadline_ms, moment = sys.argv[1], int(sys.argv[2]), sys.argv[3]
argv = sys.argv[4:]
payload = open(path, "rb").read()
master, slave = pty.openpty()
fcntl.fcntl(master, fcntl.F_SETFL, fcntl.fcntl(master, fcntl.F_GETFL) | os.O_NONBLOCK)
end = time.monotonic() + deadline_ms / 1000
out = bytearray()
pending = bytearray()
proc = None
def child():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
def start():
    global proc
    proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, preexec_fn=child, close_fds=True)
    os.close(slave)
def step():
    want = [master] if pending else []
    select.select([master], want, [], 0.05)
    try:
        while True:
            chunk = os.read(master, 65536)
            if not chunk:
                break
            out.extend(chunk)
    except (BlockingIOError, OSError):
        pass
    while pending:
        try:
            n = os.write(master, bytes(pending))
            del pending[:n]
        except BlockingIOError:
            break
def wait_for(marker):
    start_at = len(out)
    while time.monotonic() < end and not (proc is not None and proc.poll() is not None):
        if marker in out[start_at:] or marker in out:
            return True
        step()
    return False
ok = True
if moment == "late":
    pending.extend(payload)
    step()
    start()
else:
    start()
    pending.extend(b"printf 'orbita-%s\\\\n' ready\\r")
    ok = wait_for(b"orbita-ready")
    if ok and moment == "job":
        pending.extend(b"job\\r")
        ok = wait_for(b"JOB-RUNNING")
    pending.extend(payload)
while ok and time.monotonic() < end and proc.poll() is None:
    step()
timed_out = proc.poll() is None
if timed_out:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
proc.wait()
print(json.dumps({"moment": moment, "status": proc.returncode, "timedOut": timed_out, "markers": ok}))
`;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PYTHON = noPosixShell() === false ? toolPath("python3") : null;
const SKIP = noPosixShell() || (PYTHON === null ? "要 python3 的 pty" : false);

/** 这台机器上有的交互 shell；macOS 上自带的 /bin/sh 与 /bin/bash 总在里面，PATH 上另有一个 bash 也跑 */
function shells(): { name: string; argv: string[] }[] {
  if (PYTHON === null) return [];
  const found: { name: string; argv: string[] }[] = [];
  const add = (name: string, path: string | null, args: readonly string[]): void => {
    if (path === null || !existsSync(path)) return;
    if (found.some((each) => each.name.split(" ")[0] === name.split(" ")[0] && realpathSync(each.argv[0] ?? "") === realpathSync(path))) return;
    found.push({ name, argv: [path, ...args] });
  };
  add("sh", "/bin/sh", ["-i"]);
  add("bash", "/bin/bash", ["--norc", "--noprofile", "-i"]);
  add("bash (PATH)", toolPath("bash"), ["--norc", "--noprofile", "-i"]);
  add("zsh", toolPath("zsh"), ["-f", "-i"]);
  add("dash", toolPath("dash"), ["-i"]);
  return found;
}

const MOMENTS = [
  ["late", "shell 还没起来"],
  ["ready", "提示符出来以后"],
  ["job", "前台有活、跑完才读"],
] as const;

type Moment = (typeof MOMENTS)[number][0];

interface Report {
  status: number | null;
  timedOut: boolean;
  markers: boolean;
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

/** 每一步交给终端的（按 shell 拼），和 ssh 应收到的参数；前两步是「关密码」「配中转站」两个按钮 */
function steps(): { step: string; build: (shell: string) => string; args: string[] }[] {
  const off = passwordOffRemote(zh.cloud.passwordOff);
  const prepare = relayPrepareScript({ account: "orbita-relay-account-with-32char", port: 2222, sshPort: 22, publicKey: RSA_16K }, zh.cloud.relayPrepare);
  const team = teamAccountScript({ teamId: TEAM, publicKey: RSA_16K }, zh.cloud.teamAccount.script);
  const key = parsePublicKey(RSA_16K);
  ok(prepare !== null && team !== null && key.ok);
  return [
    { step: "关密码", build: () => sshSessionCommand(LOGIN, "posix", off) ?? "", args: ["-t", "--", LOGIN, off] },
    {
      step: "配中转站",
      build: () => relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 22, prepare, "posix") ?? "",
      args: ["-t", "--", "alex@relay.example.net", relayPrepareRemote(prepare)],
    },
    { step: "建团队账号", build: () => teamAccountCommand({ user: "alex", host: "192.0.2.20", port: null }, team, "posix") ?? "", args: ["-t", "--", LOGIN, relayPrepareRemote(team)] },
    { step: "放钥匙", build: () => passwordKeyCommand(LOGIN, RSA_16K, "posix") ?? "", args: ["--", LOGIN, authorizeKeyCommand(key)] },
    { step: "一行放得下的", build: () => sshSessionCommand(LOGIN, "posix") ?? "", args: ["-t", "--", LOGIN] },
  ];
}

function bench() {
  const root = mkdtempSync(join(tmpdir(), "orbita-late-reader-"));
  roots.push(root);
  const bin = join(root, "bin");
  const staged = join(root, "Application Support", "terminal-staged");
  writeFileSync(join(root, "driver.py"), DRIVER);
  mkdirSync(bin, { recursive: true });
  mkdirSync(staged, { recursive: true, mode: 0o700 });
  const stage = async (text: string): Promise<string> => {
    const path = join(staged, randomBytes(16).toString("hex"));
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    return path;
  };
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\nfor a; do printf '%s\\0' "$a"; done >> "$OUT"\nprintf '\\n' >> "$OUT"\n`);
  writeFileSync(join(bin, "job"), `#!/bin/sh\nprintf 'JOB-%s\\n' RUNNING\nsleep 1\n`);
  chmodSync(join(bin, "ssh"), 0o755);
  chmodSync(join(bin, "job"), 0o755);
  return {
    staged,
    async run(build: (shell: string) => string, argv: readonly string[], moment: Moment) {
      const bytes = await stagedInputBytesOf({ text: build, run: true }, argv[0] ?? "", process.platform, stage);
      ok(bytes !== null && bytes.enter);
      const out = join(root, `calls-${String(Math.random()).slice(2)}`);
      writeFileSync(out, "");
      const file = join(root, `payload-${String(Math.random()).slice(2)}`);
      writeFileSync(file, `${bytes.paste}\rexit\r`);
      const env = { ...childEnv(), PATH: `${bin}:${childEnv().PATH ?? "/usr/bin:/bin"}`, HOME: root, OUT: out, PS1: "$ ", PS2: "> ", TERM: "xterm-256color", ENV: "" };
      const done = spawnSync(PYTHON ?? "python3", [join(root, "driver.py"), file, String(SHELL_BUDGET_MS), moment, ...argv], { encoding: "utf8", env, timeout: SHELL_BUDGET_MS * 2 });
      strictEqual(done.status, 0, done.stderr);
      const report = JSON.parse(done.stdout.trim().split("\n").at(-1) ?? "{}") as Report;
      const calls = readFileSync(out, "utf8")
        .split("\0\n")
        .filter((line) => line !== "")
        .map((line) => line.split("\0"));
      return { line: bytes.paste, calls, report, left: readdirSync(staged) };
    },
  };
}

describe("交给终端的那一行：三个时刻写进去，ssh 收到的都一字不差", { skip: SKIP }, () => {
  it("前提（数据，不是量的）：交给终端的整段在 tty 一次至少收下的量之内", () => {
    ok(TERMINAL_LINE_MAX + "\r".length < TTY_TAKES_AT_LEAST);
  });

  it("这台机器上有哪些 shell：macOS 自带的 /bin/sh 与 /bin/bash 不跳过", () => {
    const names = shells().map((each) => each.name);
    for (const name of ["sh", "bash", "zsh", "dash"]) if (!names.includes(name)) console.log(`skip ${name}：这台机器上没有`);
    if (process.platform === "darwin") ok(names.includes("sh") && names.includes("bash"), names.join(", "));
  });

  for (const shell of shells()) {
    for (const [moment, label] of MOMENTS) {
      it(`${shell.name} · ${label}：关密码、配中转站、建团队账号、放钥匙、一行放得下的`, async () => {
        const b = bench();
        for (const each of steps()) {
          const { line, calls, report, left } = await b.run(each.build, shell.argv, moment);
          const cell = `${shell.name} · ${moment} · ${each.step}`;
          const verdict = calls.length === 1 && JSON.stringify(calls[0]) === JSON.stringify(each.args) && left.length === 0 && !report.timedOut;
          console.log(`${verdict ? "ok  " : "FAIL"} ${cell}：一行 ${String(Buffer.byteLength(line))} 字节，ssh 调了 ${String(calls.length)} 次，剩下的文件 ${String(left.length)} 个${report.timedOut ? "，超时" : ""}`);
          ok(!/[\r\n]/.test(line) && Buffer.byteLength(line) <= TERMINAL_LINE_MAX, cell);
          strictEqual(report.markers, true, `${cell}：没等到记号 ${JSON.stringify(report)}`);
          strictEqual(report.timedOut, false, `${cell}: ${JSON.stringify(report)}`);
          strictEqual(calls.length, 1, `${cell}: ${JSON.stringify(report)}`);
          deepStrictEqual(calls[0], each.args, cell);
          deepStrictEqual(left, [], `${cell}：写参数的文件还在`);
        }
      });
    }
  }
});
