import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { createPasteGate, inputBytesOf, inputTextOf, type PasteTimers, type TerminalInput } from "./terminal-input.ts";

describe("交给终端的命令", () => {
  it("写好的字原样贴；按 shell 写的问跑起来的那个 shell", () => {
    strictEqual(inputTextOf({ text: "tlmgr install x" }, "bash"), "tlmgr install x");
    strictEqual(inputTextOf({ text: (shell) => `for ${shell}` }, "pwsh"), "for pwsh");
  });

  it("只有带 run 的才回车，回车不混在贴进去的字里", () => {
    deepStrictEqual(inputBytesOf({ text: "ssh host" }, "zsh"), { paste: "ssh host", enter: false });
    deepStrictEqual(inputBytesOf({ text: "ssh host", run: true }, "zsh"), { paste: "ssh host", enter: true });
    deepStrictEqual(inputBytesOf({ text: () => "ssh host", run: false }, "zsh"), { paste: "ssh host", enter: false });
  });
});

function fakeTimers(): PasteTimers & { fire: () => void; pending: () => number } {
  let jobs: { id: number; run: () => void }[] = [];
  let next = 0;
  return {
    set: (run) => {
      next += 1;
      jobs.push({ id: next, run });
      return next;
    },
    clear: (handle) => {
      jobs = jobs.filter((job) => job.id !== handle);
    },
    fire: () => {
      const due = jobs;
      jobs = [];
      due.forEach((job) => job.run());
    },
    pending: () => jobs.length,
  };
}

function gateWithLog() {
  const sent: number[] = [];
  const timers = fakeTimers();
  const gate = createPasteGate((input: TerminalInput) => sent.push(input.token), timers, 1500);
  return { sent, timers, gate };
}

describe("贴进终端的时机：等 shell 出过第一声", () => {
  it("已经出过声的终端：马上贴", () => {
    const { sent, timers, gate } = gateWithLog();
    gate.output();
    gate.request({ text: "ssh host", token: 1, run: true });
    deepStrictEqual(sent, [1]);
    strictEqual(timers.pending(), 0);
  });

  it("还没出声：等到第一声输出才贴，只贴一次", () => {
    const { sent, timers, gate } = gateWithLog();
    gate.request({ text: "ssh host", token: 1, run: true });
    deepStrictEqual(sent, []);
    gate.output();
    deepStrictEqual(sent, [1]);
    gate.output();
    timers.fire();
    deepStrictEqual(sent, [1]);
  });

  it("等不到输出（什么都不印的 shell）：过了兜底时间照样贴", () => {
    const { sent, timers, gate } = gateWithLog();
    gate.request({ text: "ssh host", token: 1, run: true });
    timers.fire();
    deepStrictEqual(sent, [1]);
    gate.output();
    deepStrictEqual(sent, [1]);
  });

  it("出声前来了两次：只贴后一次，贴一回", () => {
    const { sent, timers, gate } = gateWithLog();
    gate.request({ text: "first", token: 1, run: true });
    gate.request({ text: "second", token: 2, run: true });
    strictEqual(timers.pending(), 1);
    gate.output();
    deepStrictEqual(sent, [2]);
    timers.fire();
    deepStrictEqual(sent, [2]);
  });

  it("视图拆了：等着的那次不再贴", () => {
    const { sent, timers, gate } = gateWithLog();
    gate.request({ text: "ssh host", token: 1, run: true });
    gate.dispose();
    timers.fire();
    gate.output();
    deepStrictEqual(sent, []);
  });
});
