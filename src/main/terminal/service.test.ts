import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { TerminalRuntimeMessage, TerminalRuntimeRequest } from "../../shared/terminal-runtime.ts";

type Listener = (event: { data: TerminalRuntimeMessage }) => void;

const posted: TerminalRuntimeRequest[] = [];
let releaseRuntime: (() => void) | null = null;
let lastChannelPort: FakePort | null = null;
let failNextCreate = false;

class FakePort {
  private listener: Listener | null = null;
  constructor() {
    lastChannelPort = this;
  }
  on(_event: "message", listener: Listener): void {
    this.listener = listener;
  }
  start(): void {}
  close(): void {}
  emit(message: TerminalRuntimeMessage): void {
    this.listener?.({ data: message });
  }
  postMessage(message: TerminalRuntimeRequest): void {
    posted.push(message);
    if (message.type === "create") {
      const fail = failNextCreate;
      failNextCreate = false;
      queueMicrotask(() =>
        this.emit(
          fail
            ? ({ type: "error", terminalId: message.terminalId, message: "spawn failed" } as TerminalRuntimeMessage)
            : ({ type: "created", terminalId: message.terminalId, shell: "bash", cwd: "/tmp/work", pid: 4242 } as TerminalRuntimeMessage),
        ),
      );
    }
  }
}

mock.module("electron", {
  namedExports: {
    MessageChannelMain: class {
      port1 = {};
      port2 = new FakePort();
    },
    utilityProcess: {
      fork: () => ({
        on: () => undefined,
        kill: () => undefined,
        postMessage: () => {
          releaseRuntime = () => lastChannelPort?.emit({ type: "ready" } as TerminalRuntimeMessage);
        },
      }),
    },
  },
});

// service.ts 是按 CommonJS 打包的，运行时路径要 __dirname
Object.assign(globalThis, { __dirname: "/nonexistent" });
const { TerminalService } = await import("./service.ts");

const ID = "0f7f5a2e-6a39-4d55-9a57-2f1d4c8b9e10";

function release(): void {
  releaseRuntime?.();
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
}

describe("TerminalService：运行时还在起来时同一个 id 来了两次 create", () => {
  it("两次都拿到同一个终端，只向运行时发一次 create（开发模式下 StrictMode 挂两次视图）", async () => {
    const service = new TerminalService();
    const first = service.create({ terminalId: ID, cols: 80, rows: 24 });
    const second = service.create({ terminalId: ID, cols: 80, rows: 24 });
    await until(() => releaseRuntime !== null);
    release();
    const settled = await Promise.race([
      Promise.all([first, second]),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 1000)),
    ]);
    service.dispose();
    if (settled === "hung") throw new Error("有一次 create 一直没有回来");
    const [a, b] = settled;
    deepStrictEqual(a, b);
    strictEqual(a.pid, 4242);
    strictEqual(posted.filter((message) => message.type === "create").length, 1);
    deepStrictEqual(
      service.list().map((info) => info.terminalId),
      [ID],
    );
  });
});

describe("TerminalService：一次 create 失败之后", () => {
  it("同一个 id 再 create 会重新开一次，能成功，不会一直拿到那次失败", async () => {
    releaseRuntime = null;
    const before = posted.filter((message) => message.type === "create").length;
    const service = new TerminalService();
    failNextCreate = true;
    const first = service.create({ terminalId: ID, cols: 80, rows: 24 });
    await until(() => releaseRuntime !== null);
    release();
    const failed = await first.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    strictEqual(failed, "spawn failed");
    const again = await service.create({ terminalId: ID, cols: 80, rows: 24 });
    service.dispose();
    strictEqual(again.pid, 4242);
    strictEqual(posted.filter((message) => message.type === "create").length - before, 2);
  });
});
