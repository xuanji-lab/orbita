/**
 * 真 ConPTY，只在 Windows 上跑：真的 node-pty 经真的 runtime.ts。守两件事——
 * node-pty 的 agent 在进程一死就有 exitCode，早于 exit 事件（runtime 的 exitCodeOf 读的就是它）；
 * shell 死了以后关终端、整个停，一次 taskkill 也不起，也不调 pty.kill()；活着的终端照旧起一次 taskkill、被杀掉。
 *
 * taskkill 是 PATH 最前面的替身：node.exe 的一份拷贝改名 taskkill.exe，NODE_OPTIONS 预载的脚本把参数记进文件就退出；
 * 只有活终端那一格，把本测试起的那个 shell 的 pid 交给真的 taskkill。开头先查 PATH 上解析到的确实是替身。
 * runtime 起的子进程经 node:child_process 的包装记下来，等它们退出再读记录，不靠睡。
 *
 * 收尾：shell 自己死了、我们照规矩没调 pty.kill() 的那些，node-pty 的 conout Worker（里面一直 listen 着一个 server）
 * 与 in/out socket 不会自己关，进程就退不掉。after 里经 node-pty 自己的对象把它们放掉（读法同 runtime 的 exitCodeOf，
 * 字段不在就跳过），绝不对它们调 pty.kill()——那是按 pid 杀。万一对 node-pty 内部猜错了还有东西吊着进程，
 * 最后有一个 unref 的定时器：它自己不吊着进程，只在别的东西吊着时才到点，到点 process.exit()（不带参数，runner 记下的退出码不变），
 * 免得 CI 上这份文件永远不结束。
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import * as childProcess from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it, mock } from "node:test";
import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from "node-pty";
import type { TerminalRuntimeRequest } from "../shared/terminal-runtime.ts";

const WINDOWS = process.platform === "win32";

/** 一格里等 shell 起来、死掉、进程没了的上限：CI 上冷启动 PowerShell 也够，只在出错时等满 */
const BUDGET_MS = 30_000;

/** 收尾之后进程还在就退出：node-pty 自己放 Worker 要等 1 秒排空，这里留足 */
const LAST_RESORT_EXIT_MS = 10_000;

const RECORDER = `
const path = require("node:path");
if (path.basename(process.execPath).toLowerCase() === "taskkill.exe") {
  const args = process.argv.slice(2);
  require("node:fs").appendFileSync(process.env.ORBITA_TASKKILL_LOG, JSON.stringify(args) + "\\n");
  if (process.env.ORBITA_TASKKILL_ALLOW !== undefined && args[0] === process.env.ORBITA_TASKKILL_ALLOW) {
    const real = path.join(process.env.SystemRoot || "C:\\\\Windows", "System32", "taskkill.exe");
    require("node:child_process").spawnSync(real, ["/pid", args[0], "/T", "/F"], { stdio: "ignore", windowsHide: true });
  }
  process.exit(0);
}
`;

interface Watched {
  pty: IPty;
  kills: number;
  exitCode: number | undefined;
}

const watched: Watched[] = [];
const started: { file: string; args: readonly string[]; closed: boolean }[] = [];

const realPty = WINDOWS ? await import("node-pty") : null;
if (realPty !== null) {
  mock.module("node-pty", {
    namedExports: {
      spawn: (file: string, args: string[] | string, options: IPtyForkOptions | IWindowsPtyForkOptions): IPty => {
        const pty = realPty.spawn(file, args, options);
        const entry: Watched = { pty, kills: 0, exitCode: undefined };
        const kill = pty.kill.bind(pty);
        pty.kill = (signal?: string) => {
          entry.kills += 1;
          kill(signal);
        };
        pty.onExit(({ exitCode }) => {
          entry.exitCode = exitCode;
        });
        watched.push(entry);
        return pty;
      },
    },
  });
  mock.module("node:child_process", {
    namedExports: {
      ...childProcess,
      spawn: (file: string, args: readonly string[], options: childProcess.SpawnOptions) => {
        const child = childProcess.spawn(file, args, options);
        const entry = { file, args, closed: false };
        child.once("close", () => {
          entry.closed = true;
        });
        started.push(entry);
        return child;
      },
    },
  });
}

let parentListener: (event: unknown) => void = () => undefined;
(process as unknown as { parentPort: unknown }).parentPort = {
  on: (_event: string, listener: (event: unknown) => void) => {
    parentListener = listener;
  },
  postMessage: () => undefined,
  start: () => undefined,
};

const runtime = WINDOWS ? await import("./runtime.ts") : null;

const posted: { type?: string; terminalId?: string; pid?: number; event?: { terminalId: string; sequence: number } }[] = [];
let portListener: (event: { data: unknown }) => void = () => undefined;
const send = (request: TerminalRuntimeRequest): void => portListener({ data: request });
parentListener({
  data: { type: "orbita-terminal-port" },
  ports: [
    {
      on: (_event: string, listener: (event: { data: unknown }) => void) => {
        portListener = listener;
      },
      postMessage: (message: (typeof posted)[number]) => {
        posted.push(message);
        if (message.type === "output" && message.event !== undefined) {
          send({ type: "ack", terminalId: message.event.terminalId, sequence: message.event.sequence });
        }
      },
      start: () => undefined,
    },
  ],
});

function need<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`缺：${what}`);
  return value;
}

async function until(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + BUDGET_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`等不到：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const root = WINDOWS ? mkdtempSync(join(tmpdir(), "orbita-conpty-")) : "";
const log = join(root, "taskkill.log");

function recorded(): string[][] {
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string[]);
}

function fresh(): void {
  writeFileSync(log, "");
  started.length = 0;
  delete process.env["ORBITA_TASKKILL_ALLOW"];
}

if (WINDOWS) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  copyFileSync(process.execPath, join(bin, "taskkill.exe"));
  const recorder = join(root, "record-taskkill.cjs");
  writeFileSync(recorder, RECORDER);
  process.env["PATH"] = `${bin};${process.env["PATH"] ?? ""}`;
  process.env["NODE_OPTIONS"] = `--require "${recorder.replaceAll("\\", "/")}"`;
  process.env["ORBITA_TASKKILL_LOG"] = log;
  fresh();
}

/** 调 owner 上名为 name 的方法；不在、不是函数就跳过 */
function callIfThere(owner: unknown, name: string): void {
  const method: unknown = Reflect.get(Object(owner), name);
  if (typeof method === "function") Reflect.apply(method, owner, []);
}

/** shell 已经死了、没被 kill 的 PTY：放掉 node-pty 的 conout Worker 与两个 socket，不碰 pid */
function release(pty: IPty): void {
  const agent: unknown = Reflect.get(pty, "_agent");
  callIfThere(Reflect.get(Object(agent), "_conoutSocketWorker"), "dispose");
  callIfThere(Reflect.get(Object(agent), "_inSocket"), "destroy");
  callIfThere(Reflect.get(Object(agent), "_outSocket"), "destroy");
}

after(() => {
  if (!WINDOWS) return;
  send({ type: "shutdown" });
  for (const entry of watched) {
    if (entry.kills > 0) continue;
    try {
      release(entry.pty);
    } catch (error) {
      console.log(`放不掉 node-pty 的对象（不算失败，靠最后的定时器退出）：${String(error)}`);
    }
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.log(`临时目录没删掉（不算失败）：${root}：${String(error)}`);
  }
  setTimeout(() => process.exit(), LAST_RESORT_EXIT_MS).unref();
});

let next = 0;
async function open(): Promise<{ id: string; pid: number; entry: Watched }> {
  next += 1;
  const id = `c${String(next)}`;
  const before = watched.length;
  send({ type: "create", terminalId: id, cols: 80, rows: 24, cwd: root });
  strictEqual(watched.length, before + 1, JSON.stringify(posted.filter((message) => message.terminalId === id)));
  const entry = need(watched.at(-1), "runtime 起的 PTY");
  const created = need(posted.find((message) => message.type === "created" && message.terminalId === id), "created");
  strictEqual(created.pid, entry.pty.pid);
  await until(`${id} 的 shell 出第一段输出`, () => posted.some((message) => message.type === "output" && message.event?.terminalId === id));
  return { id, pid: entry.pty.pid, entry };
}

/** shell 自己退出，等到它的进程没了、node-pty 记下了退出码；exit 事件这时还不该来 */
async function died(terminal: { id: string; pid: number; entry: Watched }): Promise<void> {
  const exitCodeOf = need(runtime, "runtime").exitCodeOf;
  send({ type: "input", terminalId: terminal.id, data: "exit\r" });
  await until(`${terminal.id} 的 shell 进程没了`, () => !alive(terminal.pid));
  await until(`${terminal.id} 的退出码`, () => exitCodeOf(terminal.entry.pty) !== undefined);
  strictEqual(terminal.entry.exitCode, undefined, "exit 事件已经来了，这一格要在它之前关");
}

const close = (how: "kill" | "shutdown", id: string): void => send(how === "kill" ? { type: "kill", terminalId: id } : { type: "shutdown" });

if (!WINDOWS) {
  it("真 ConPTY 上关掉 shell 已经死了的终端", { skip: "只在 Windows 上跑：要真的 ConPTY 与 taskkill" }, () => undefined);
} else {
  describe("真 ConPTY：shell 死了以后关终端", () => {
    it("前提：PATH 上解析到的 taskkill 是替身", () => {
      fresh();
      const probe = childProcess.spawnSync("taskkill", ["/pid", "0", "/T", "/F"], { windowsHide: true, encoding: "utf8", timeout: BUDGET_MS });
      deepStrictEqual(recorded(), [["0", "/T", "/F"]], `解析到的不是替身：${probe.stdout}${probe.stderr}`);
    });

    it("node-pty 在进程一死就有退出码，exit 事件在它之后，两个数一样", async () => {
      fresh();
      const exitCodeOf = need(runtime, "runtime").exitCodeOf;
      const terminal = await open();
      strictEqual(exitCodeOf(terminal.entry.pty), undefined);
      send({ type: "input", terminalId: terminal.id, data: "exit\r" });
      await until("退出码", () => exitCodeOf(terminal.entry.pty) !== undefined);
      strictEqual(terminal.entry.exitCode, undefined, "exit 事件不该早于退出码");
      await until("exit 事件", () => terminal.entry.exitCode !== undefined);
      strictEqual(terminal.entry.exitCode, exitCodeOf(terminal.entry.pty));
      close("kill", terminal.id);
      deepStrictEqual(started, []);
    });

    for (const how of ["kill", "shutdown"] as const) {
      it(`shell 死了、exit 事件还没来，${how}：不起 taskkill，也不调 pty.kill()`, async () => {
        fresh();
        const terminal = await open();
        await died(terminal);
        close(how, terminal.id);
        deepStrictEqual(started, []);
        strictEqual(terminal.entry.kills, 0);
        deepStrictEqual(recorded(), []);
        if (how === "shutdown") ok(posted.some((message) => message.type === "stopped"));
      });

      it(`exit 事件来了以后，${how}：不起 taskkill，也不调 pty.kill()`, async () => {
        fresh();
        const terminal = await open();
        await died(terminal);
        await until("exit 事件", () => terminal.entry.exitCode !== undefined);
        close(how, terminal.id);
        deepStrictEqual(started, []);
        strictEqual(terminal.entry.kills, 0);
      });

      it(`还活着的终端，${how}：起一次 taskkill 指向它的 pid，调一次 pty.kill()，进程没了`, async () => {
        fresh();
        const terminal = await open();
        process.env["ORBITA_TASKKILL_ALLOW"] = String(terminal.pid);
        close(how, terminal.id);
        deepStrictEqual(
          started.map(({ file, args }) => ({ file, args })),
          [{ file: "taskkill", args: ["/pid", String(terminal.pid), "/T", "/F"] }],
        );
        strictEqual(terminal.entry.kills, 1);
        await until("taskkill 替身退出", () => started.every((child) => child.closed));
        deepStrictEqual(recorded(), [[String(terminal.pid), "/T", "/F"]]);
        await until(`${terminal.id} 的 shell 进程没了`, () => !alive(terminal.pid));
      });
    }
  });
}
