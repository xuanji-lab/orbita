/**
 * runtime 的 input / 输出 / 退出 / kill / shutdown 经 WriteQueue 走：node-pty 与 parentPort 换成替身，跑真的 runtime.ts。
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { tmpdir } from "node:os";
import { before, describe, it, mock } from "node:test";
import type { TerminalRuntimeRequest } from "../shared/terminal-runtime.ts";
import { WRITE_BLOCK_BYTES, WRITE_FALLBACK_MS, WRITE_QUIET_MS } from "./write-queue.ts";

interface FakePty {
  pid: number;
  writes: string[];
  /** 杀掉、退出之后还往里写的 */
  dead: string[];
  killed: boolean;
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
    data: (text) => onData(text),
    exit: (code) => {
      fake.killed = true;
      onExit({ exitCode: code });
    },
  };
  ptys.push(fake);
  return {
    pid: fake.pid,
    write: (text: string) => {
      (fake.killed ? fake.dead : fake.writes).push(text);
    },
    resize: () => undefined,
    kill: () => {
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

mock.module("node-pty", { namedExports: { spawn: fakeSpawn } });

let send: (request: TerminalRuntimeRequest) => void = () => undefined;
const posted: unknown[] = [];

before(async () => {
  let parentListener: (event: unknown) => void = () => undefined;
  (process as unknown as { parentPort: unknown }).parentPort = {
    on: (_event: string, listener: (event: unknown) => void) => {
      parentListener = listener;
    },
    postMessage: () => undefined,
    start: () => undefined,
  };
  await import("./runtime.ts");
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
  send = (request) => portListener({ data: request });
});

let next = 0;
function open(): { id: string; pty: FakePty } {
  next += 1;
  const id = `t${String(next)}`;
  send({ type: "create", terminalId: id, cols: 80, rows: 24, cwd: tmpdir() });
  const pty = ptys.at(-1);
  ok(pty !== undefined);
  return { id, pty };
}

const LONG = "p".repeat(WRITE_BLOCK_BYTES * 3 + 5);

describe("runtime：input 经写队列", () => {
  it("敲键当场写；长的一段先写一块，输出静下来再写下一块；之后的回车排在后面", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { id, pty } = open();
    send({ type: "input", terminalId: id, data: "l" });
    deepStrictEqual(pty.writes, ["l"]);
    send({ type: "input", terminalId: id, data: LONG });
    send({ type: "input", terminalId: id, data: "\r" });
    strictEqual(pty.writes.length, 2);
    pty.data("echo");
    t.mock.timers.tick(WRITE_QUIET_MS);
    strictEqual(pty.writes.length, 3);
    for (let round = 0; round < 20; round += 1) t.mock.timers.tick(WRITE_FALLBACK_MS);
    strictEqual(pty.writes.join(""), `l${LONG}\r`);
    ok(pty.writes.every((each) => Buffer.byteLength(each) <= WRITE_BLOCK_BYTES));
  });

  it("pty 退出：排着的不再写", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { id, pty } = open();
    send({ type: "input", terminalId: id, data: LONG });
    pty.exit(0);
    for (let round = 0; round < 20; round += 1) t.mock.timers.tick(WRITE_FALLBACK_MS);
    strictEqual(pty.writes.length, 1);
    deepStrictEqual(pty.dead, []);
  });

  it("kill 与 shutdown：排着的不再写，也不往死掉的 pty 写", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const killed = open();
    send({ type: "input", terminalId: killed.id, data: LONG });
    send({ type: "kill", terminalId: killed.id });
    const stopped = open();
    send({ type: "input", terminalId: stopped.id, data: LONG });
    send({ type: "shutdown" });
    for (let round = 0; round < 20; round += 1) t.mock.timers.tick(WRITE_FALLBACK_MS);
    strictEqual(killed.pty.writes.length, 1);
    strictEqual(stopped.pty.writes.length, 1);
    deepStrictEqual([...killed.pty.dead, ...stopped.pty.dead], []);
    ok(killed.pty.killed && stopped.pty.killed);
    ok(posted.some((message) => (message as { type?: string }).type === "stopped"));
  });
});
