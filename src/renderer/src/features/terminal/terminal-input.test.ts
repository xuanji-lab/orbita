import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { createPasteGate, inputBytesOf, inputTextOf, stagedInputBytesOf, stagedPathOf, type PasteTimers, type TerminalInput } from "./terminal-input.ts";

describe("交给终端的命令", () => {
  it("写好的字原样贴；按 shell 写的问跑起来的那个 shell", () => {
    strictEqual(inputTextOf({ text: "tlmgr install x" }, "bash"), "tlmgr install x");
    strictEqual(inputTextOf({ text: (shell) => `for ${shell}` }, "pwsh"), "for pwsh");
  });

  it("只有带 run 的才回车，回车不混在贴进去的字里", () => {
    deepStrictEqual(inputBytesOf({ text: "ssh host" }, "zsh", "linux"), { paste: "ssh host", enter: false });
    deepStrictEqual(inputBytesOf({ text: "ssh host", run: true }, "zsh", "linux"), { paste: "ssh host", enter: true });
    deepStrictEqual(inputBytesOf({ text: () => "ssh host", run: false }, "zsh", "linux"), { paste: "ssh host", enter: false });
  });

  it("POSIX shell 上不止一行的不贴；PowerShell、cmd 上照旧", () => {
    for (const shell of ["zsh", "bash", "sh", "fish", ""]) strictEqual(inputBytesOf({ text: "a \\\nb", run: true }, shell, "darwin"), null, shell);
    strictEqual(inputBytesOf({ text: "a\rb" }, "bash", "linux"), null);
    deepStrictEqual(inputBytesOf({ text: "a +\nb" }, "pwsh", "win32"), { paste: "a +\nb", enter: false });
    deepStrictEqual(inputBytesOf({ text: "a +\nb" }, "", "win32"), { paste: "a +\nb", enter: false });
  });
});

describe("交给终端的那一刻：放不进一行的参数写进文件", () => {
  const build = (shell: string): string => {
    const pathOf = stagedPathOf();
    if (pathOf === null) return `copy:${shell}`;
    const path = pathOf("LONG");
    return path === null ? "" : `run ${path}`;
  };

  it("拼的人要的参数交给 stage 写一次，这一行用拿回的路径；不在交给终端时拿不到路径", async () => {
    const staged: string[] = [];
    const bytes = await stagedInputBytesOf({ text: build, run: true }, "bash", "darwin", async (text) => {
      staged.push(text);
      return "/data/terminal-staged/f1";
    });
    deepStrictEqual(staged, ["LONG"]);
    deepStrictEqual(bytes, { paste: "run /data/terminal-staged/f1", enter: true });
    strictEqual(stagedPathOf(), null);
    strictEqual(build("bash"), "copy:bash");
  });

  it("写不成：不出命令、不回车", async () => {
    strictEqual(await stagedInputBytesOf({ text: build, run: true }, "bash", "darwin", async () => null), null);
    strictEqual(stagedPathOf(), null);
  });

  it("两个参数、第一个写不成：第二个不再写", async () => {
    const two = (): string => {
      const pathOf = stagedPathOf();
      return pathOf === null ? "copy" : `run ${pathOf("A") ?? ""} ${pathOf("B") ?? ""}`;
    };
    const staged: string[] = [];
    const bytes = await stagedInputBytesOf({ text: two, run: true }, "bash", "darwin", async (text) => {
      staged.push(text);
      return null;
    });
    strictEqual(bytes, null);
    deepStrictEqual(staged, ["A"]);
  });

  it("用不着文件的：一次也不调 stage", async () => {
    let calls = 0;
    const bytes = await stagedInputBytesOf({ text: "ssh -t -- host", run: true }, "zsh", "linux", async () => {
      calls += 1;
      return null;
    });
    deepStrictEqual(bytes, { paste: "ssh -t -- host", enter: true });
    strictEqual(calls, 0);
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
