/**
 * 跑真的 runtime.ts：node-pty、node:child_process 与 parentPort 换成替身。
 * runtime.ts 里用到 pty.pid 的只有两处：created 里报给主进程（替身的数，只比一比），Windows 上交给 taskkill（替身记下来，不跑）。
 * POSIX 上杀终端只调 pty.kill()（替身），不对 pid 发信号。平台由测试换，不看跑在哪。
 * 替身同真的 WindowsTerminal 一样带一个 _agent，进程死了它的 exitCode 先有，exit 事件后来
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import * as childProcess from "node:child_process";
import { tmpdir } from "node:os";
import { describe, it, mock } from "node:test";
import type { TerminalRuntimeRequest } from "../shared/terminal-runtime.ts";

interface FakePty {
  pid: number;
  writes: string[];
  /** 杀掉、退出之后还往里写的 */
  dead: string[];
  killed: boolean;
  /** pty.kill() 被调了几次 */
  kills: number;
  /** _agent.exitCode：进程死了、exit 事件还没来时就有 */
  exitCode: unknown;
  /** _agent 的样子：同 node-pty 1.1.0 的、没有这个字段的、一读就抛错的 */
  agent: "node-pty" | "none" | "throws";
  data: (text: string) => void;
  exit: (code: number) => void;
}

const ptys: FakePty[] = [];

function fakeSpawn(): unknown {
  let onData: (text: string) => void = () => undefined;
  let onExit: (event: { exitCode: number }) => void = () => undefined;
  const fake: FakePty = {
    pid: 1000 + ptys.length,
    writes: [],
    dead: [],
    killed: false,
    kills: 0,
    exitCode: undefined,
    agent: "node-pty",
    data: (text) => onData(text),
    exit: (code) => {
      fake.killed = true;
      onExit({ exitCode: code });
    },
  };
  ptys.push(fake);
  const agent = {
    get exitCode(): unknown {
      if (fake.agent === "throws") throw new Error("agent gone");
      return fake.exitCode;
    },
  };
  return {
    get _agent() {
      return fake.agent === "none" ? undefined : agent;
    },
    pid: fake.pid,
    write: (text: string) => {
      (fake.killed ? fake.dead : fake.writes).push(text);
    },
    resize: () => undefined,
    kill: () => {
      fake.kills += 1;
      fake.killed = true;
    },
    onData: (listener: (text: string) => void) => {
      onData = listener;
    },
    onExit: (listener: (event: { exitCode: number }) => void) => {
      onExit = listener;
    },
  };
}

/** runtime 想起的子进程：只记下来 */
const spawned: { file: string; args: readonly string[]; options: unknown }[] = [];

mock.module("node-pty", { namedExports: { spawn: fakeSpawn } });
mock.module("node:child_process", {
  namedExports: {
    ...childProcess,
    spawn: (file: string, args: readonly string[], options: unknown) => {
      spawned.push({ file, args, options });
      return { on: () => undefined };
    },
  },
});

let parentListener: (event: unknown) => void = () => undefined;
(process as unknown as { parentPort: unknown }).parentPort = {
  on: (_event: string, listener: (event: unknown) => void) => {
    parentListener = listener;
  },
  postMessage: () => undefined,
  start: () => undefined,
};

await import("./runtime.ts");

const posted: unknown[] = [];
let portListener: (event: { data: unknown }) => void = () => undefined;
parentListener({
  data: { type: "orbita-terminal-port" },
  ports: [
    {
      on: (_event: string, listener: (event: { data: unknown }) => void) => {
        portListener = listener;
      },
      postMessage: (message: unknown) => posted.push(message),
      start: () => undefined,
    },
  ],
});
const send = (request: TerminalRuntimeRequest): void => portListener({ data: request });

const PLATFORM = Object.getOwnPropertyDescriptor(process, "platform");

function asPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return run();
  } finally {
    if (PLATFORM !== undefined) Object.defineProperty(process, "platform", PLATFORM);
  }
}

const taskkill = (pid: number) => ({ file: "taskkill", args: ["/pid", String(pid), "/T", "/F"], options: { stdio: "ignore", windowsHide: true } });

let next = 0;
function open(): { id: string; pty: FakePty } {
  next += 1;
  const id = `t${String(next)}`;
  send({ type: "create", terminalId: id, cols: 80, rows: 24, cwd: tmpdir() });
  const pty = ptys.at(-1);
  ok(pty !== undefined);
  return { id, pty };
}

describe("runtime：input 原样写进 PTY", () => {
  it("敲的、贴的，来一条写一条，不切、不等", () => {
    const { id, pty } = open();
    const long = "p".repeat(20_000);
    send({ type: "input", terminalId: id, data: "l" });
    send({ type: "input", terminalId: id, data: long });
    send({ type: "input", terminalId: id, data: "\r" });
    deepStrictEqual(pty.writes, ["l", long, "\r"]);
  });
});

describe("runtime：kill 与 shutdown", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    it(`${platform}：还活着的 PTY 被杀；Windows 上要起的 taskkill 只记下、指的是替身的 pid`, () => {
      send({ type: "shutdown" });
      spawned.length = 0;
      const killed = open();
      asPlatform(platform, () => send({ type: "kill", terminalId: killed.id }));
      const stopped = open();
      asPlatform(platform, () => send({ type: "shutdown" }));
      send({ type: "input", terminalId: killed.id, data: "x" });
      deepStrictEqual([...killed.pty.dead, ...stopped.pty.dead], []);
      ok(killed.pty.killed && stopped.pty.killed);
      deepStrictEqual(spawned, platform === "win32" ? [taskkill(killed.pty.pid), taskkill(stopped.pty.pid)] : []);
      ok(posted.some((message) => (message as { type?: string }).type === "stopped"));
      ok(posted.some((message) => (message as { type?: string; pid?: number }).type === "created" && (message as { pid?: number }).pid === killed.pty.pid));
    });
  }
});

describe("runtime：PTY 已经退出、输出还没排空时再杀", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    for (const how of ["kill", "shutdown"] as const) {
      it(`${platform} · 出了输出、退出了，再 ${how}：不起 taskkill，也不调 pty.kill()`, () => {
        send({ type: "shutdown" });
        spawned.length = 0;
        const { id, pty } = open();
        pty.data("bye");
        pty.exit(0);
        asPlatform(platform, () => send(how === "kill" ? { type: "kill", terminalId: id } : { type: "shutdown" }));
        deepStrictEqual(spawned, []);
        strictEqual(pty.kills, 0);
      });
    }
  }
});

describe("runtime：进程已经死了、exit 事件还没来时再杀", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    for (const how of ["kill", "shutdown"] as const) {
      for (const code of [0, 1]) {
        it(`${platform} · 退出码 ${String(code)} 已经有了、没发 exit，再 ${how}：不起 taskkill，也不调 pty.kill()`, () => {
          send({ type: "shutdown" });
          spawned.length = 0;
          const { id, pty } = open();
          pty.data("bye");
          pty.exitCode = code;
          asPlatform(platform, () => send(how === "kill" ? { type: "kill", terminalId: id } : { type: "shutdown" }));
          deepStrictEqual(spawned, []);
          strictEqual(pty.kills, 0);
        });
      }
    }
  }
});

describe("runtime：读不到退出码，照活着的杀", () => {
  const shapes = [
    ["没有 _agent", (pty: FakePty) => (pty.agent = "none")],
    ["exitCode 不是数", (pty: FakePty) => (pty.exitCode = null)],
    ["一读就抛错", (pty: FakePty) => (pty.agent = "throws")],
  ] as const;
  for (const [label, shape] of shapes) {
    for (const how of ["kill", "shutdown"] as const) {
      it(`win32 · ${label}，${how}：起一次 taskkill、调一次 pty.kill()`, () => {
        send({ type: "shutdown" });
        spawned.length = 0;
        posted.length = 0;
        const { id, pty } = open();
        shape(pty);
        asPlatform("win32", () => send(how === "kill" ? { type: "kill", terminalId: id } : { type: "shutdown" }));
        deepStrictEqual(spawned, [taskkill(pty.pid)]);
        strictEqual(pty.kills, 1);
        if (how === "shutdown") ok(posted.some((message) => (message as { type?: string }).type === "stopped"));
      });
    }
  }
});
