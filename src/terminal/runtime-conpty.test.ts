/**
 * 真 ConPTY，只在 Windows 上跑：真的 node-pty 经真的 runtime.ts。守两件事——
 * node-pty 的 agent 在进程一死就有 exitCode，早于 exit 事件（runtime 的 exitCodeOf 读的就是它）；
 * shell 死了以后关终端、整个停，一次 taskkill 也不起，也不调 pty.kill()；活着的终端照旧起一次 taskkill、被杀掉。
 *
 * taskkill 是 PATH 最前面的替身：node.exe 的一份拷贝改名 taskkill.exe，NODE_OPTIONS 预载的脚本把参数记进文件就退出；
 * 只有活终端那一格，把本测试起的那个 shell 的 pid 交给真的 taskkill。开头先查 PATH 上解析到的确实是替身。
 * runtime 起的子进程经 node:child_process 的包装记下来，等它们退出再读记录，不靠睡。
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
const started: { file: string; args: readonly string[]; exited: Promise<void> }[] = [];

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
        started.push({ file, args, exited: new Promise((resolve) => child.once("close", () => resolve())) });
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

after(() => {
  if (!WINDOWS) return;
  send({ type: "shutdown" });
  rmSync(root, { recursive: true, force: true });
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
      const probe = childProcess.spawnSync("taskkill", ["/pid", "0", "/T", "/F"], { windowsHide: true, encoding: "utf8" });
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
        await Promise.all(started.map((child) => child.exited));
        deepStrictEqual(recorded(), [[String(terminal.pid), "/T", "/F"]]);
        await until(`${terminal.id} 的 shell 进程没了`, () => !alive(terminal.pid));
      });
    }
  });
}
