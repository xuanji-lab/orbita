import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readSource } from "../shared/source-text.test-util.ts";
import { WRITE_BLOCK_BYTES, WRITE_FALLBACK_MS, WRITE_QUIET_MS, WriteQueue, writeBlocksOf, type WriteClock } from "./write-queue.ts";

/** 注入的钟：只在 tick 时往前走 */
function fakeClock(): WriteClock & { now: () => number; tick: (ms: number) => void; pending: () => number } {
  let now = 0;
  let id = 0;
  const tasks = new Map<number, { at: number; run: () => void }>();
  return {
    set: (run, ms) => {
      id += 1;
      tasks.set(id, { at: now + ms, run });
      return id;
    },
    clear: (handle) => {
      tasks.delete(handle as number);
    },
    now: () => now,
    pending: () => tasks.size,
    tick(ms) {
      const end = now + ms;
      for (;;) {
        let first: [number, { at: number; run: () => void }] | null = null;
        for (const entry of tasks) if (entry[1].at <= end && (first === null || entry[1].at < first[1].at || (entry[1].at === first[1].at && entry[0] < first[0]))) first = entry;
        if (first === null) break;
        tasks.delete(first[0]);
        now = first[1].at;
        first[1].run();
      }
      now = end;
    },
  };
}

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

function bench() {
  const clock = fakeClock();
  const writes: { at: number; data: string }[] = [];
  const queue = new WriteQueue((data) => writes.push({ at: clock.now(), data }), clock);
  return { clock, writes, queue, written: () => writes.map((each) => each.data).join("") };
}

describe("WriteQueue：敲键照旧当场写", () => {
  it("队列空着、至多一块：同步写下去，不排计时器", () => {
    const { clock, writes, queue } = bench();
    queue.input("l");
    deepStrictEqual(writes, [{ at: 0, data: "l" }]);
    const full = "x".repeat(WRITE_BLOCK_BYTES);
    queue.input(full);
    strictEqual(writes.length, 2);
    strictEqual(writes[1]?.data, full);
    strictEqual(clock.pending(), 0);
    ok(queue.idle);
  });

  it("排空、静下来以后，再敲的又是当场写", () => {
    const { clock, writes, queue } = bench();
    queue.input("y".repeat(WRITE_BLOCK_BYTES * 2));
    clock.tick(WRITE_FALLBACK_MS * 3);
    ok(queue.idle);
    const before = writes.length;
    queue.input("a");
    strictEqual(writes.length, before + 1);
  });
});

describe("WriteQueue：块的大小与切法", () => {
  it("15 KB：每块至多 512 字节，拼回来一字不差；第一块当场写", () => {
    const { clock, writes, queue, written } = bench();
    const text = `ssh -t -- host \\\n${"'abc def' \\\n".repeat(1400)}`;
    ok(bytes(text) > 15_000);
    queue.input(text);
    strictEqual(writes.length, 1);
    clock.tick(WRITE_FALLBACK_MS * 100);
    strictEqual(written(), text);
    for (const each of writes) ok(bytes(each.data) <= WRITE_BLOCK_BYTES && bytes(each.data) > 0);
  });

  it("不切开一个字的 UTF-8、不切开代理对、不切开 bracketed paste 的标记", () => {
    for (const lead of [0, 1, 2, 509, 510, 511]) {
      const text = `${"a".repeat(lead)}\u001b[200~${"汉😀é".repeat(300)}\u001b[201~`;
      const blocks = writeBlocksOf(text);
      strictEqual(blocks.join(""), text);
      for (const block of blocks) {
        ok(bytes(block) <= WRITE_BLOCK_BYTES);
        strictEqual(Buffer.from(block, "utf8").toString("utf8"), block, "代理对被切开");
        ok(!/\u001b(\[[0-9;]*)?$/.test(block), `转义序列被切开：${JSON.stringify(block.slice(-8))}`);
        ok(!/^[0-9;]*~/.test(block) || block === blocks[0], "转义序列的后半在下一块");
      }
    }
  });
});

describe("WriteQueue：等输出静下来，没有输出或一直不停就按固定的时间", () => {
  it("一块之后：输出静了 5 ms 才写下一块", () => {
    const { clock, writes, queue } = bench();
    queue.input("q".repeat(WRITE_BLOCK_BYTES * 3));
    strictEqual(writes.length, 1);
    clock.tick(1);
    queue.output();
    clock.tick(2);
    queue.output();
    clock.tick(WRITE_QUIET_MS - 1);
    strictEqual(writes.length, 1);
    clock.tick(1);
    strictEqual(writes.length, 2);
    strictEqual(writes[1]?.at, 3 + WRITE_QUIET_MS);
  });

  it("一直没有输出：过 WRITE_FALLBACK_MS 写下一块；输出一直不停也一样", () => {
    const silent = bench();
    silent.queue.input("s".repeat(WRITE_BLOCK_BYTES * 3));
    silent.clock.tick(WRITE_FALLBACK_MS - 1);
    strictEqual(silent.writes.length, 1);
    silent.clock.tick(1);
    deepStrictEqual(
      silent.writes.map((each) => each.at),
      [0, WRITE_FALLBACK_MS],
    );
    const flood = bench();
    flood.queue.input("f".repeat(WRITE_BLOCK_BYTES * 3));
    for (let t = 0; t < WRITE_FALLBACK_MS * 2; t += 2) {
      flood.clock.tick(2);
      flood.queue.output();
    }
    deepStrictEqual(
      flood.writes.map((each) => each.at),
      [0, WRITE_FALLBACK_MS, WRITE_FALLBACK_MS * 2],
    );
  });
});

describe("WriteQueue：排着的时候来的，一律排在后面", () => {
  it("贴的中间敲字、回车、又贴一次：写出去的顺序就是来的顺序，不穿插", () => {
    const { clock, queue, written, writes } = bench();
    const first = "1".repeat(WRITE_BLOCK_BYTES * 2 + 7);
    const second = "2".repeat(WRITE_BLOCK_BYTES + 1);
    queue.input(first);
    queue.input("x");
    queue.input("\r");
    queue.input(second);
    queue.input("\r");
    strictEqual(written(), first.slice(0, WRITE_BLOCK_BYTES));
    clock.tick(WRITE_FALLBACK_MS * 20);
    strictEqual(written(), `${first}x\r${second}\r`);
    ok(writes.every((each) => bytes(each.data) <= WRITE_BLOCK_BYTES));
  });

  it("最后一块写下去、还没静下来时敲的字：等它静下来再写", () => {
    const { clock, queue, writes } = bench();
    queue.input("z".repeat(WRITE_BLOCK_BYTES + 1));
    clock.tick(WRITE_FALLBACK_MS);
    strictEqual(writes.length, 2);
    queue.input("\r");
    strictEqual(writes.length, 2);
    clock.tick(WRITE_FALLBACK_MS);
    strictEqual(writes.at(-1)?.data, "\r");
  });
});

describe("WriteQueue：杀掉、退出、停", () => {
  it("drop：计时器清掉，排着的不写，之后来的也不写", () => {
    const { clock, queue, writes } = bench();
    queue.input("k".repeat(WRITE_BLOCK_BYTES * 4));
    queue.drop();
    strictEqual(clock.pending(), 0);
    clock.tick(WRITE_FALLBACK_MS * 10);
    queue.input("a");
    queue.output();
    strictEqual(writes.length, 1);
    strictEqual(clock.pending(), 0);
  });

  it("写进已经死掉的 pty 抛错：不往外抛，队列作废", () => {
    const clock = fakeClock();
    let calls = 0;
    const queue = new WriteQueue(() => {
      calls += 1;
      if (calls > 1) throw new Error("pty 已经退出");
    }, clock);
    queue.input("d".repeat(WRITE_BLOCK_BYTES * 3));
    clock.tick(WRITE_FALLBACK_MS * 10);
    strictEqual(calls, 2);
    strictEqual(clock.pending(), 0);
    queue.input("a");
    strictEqual(calls, 2);
  });
});

/**
 * macOS 的样子（注入的模型，Linux 上测得到的只有这个）：tty 一次至多收 1022 字节，余下的等 shell 读过才进去；
 * shell 读到一块，过一会儿回显；回显出来之前又收到字，就算坏了（审查推断的 bash 3.2 行编辑器重放缓冲）。
 * 这个模型说不出：真的 bash 3.2 行编辑器什么时候重放、5 ms 在一台忙的 Mac 上够不够、ConPTY 的做法。
 * 这些由 macOS 与 Windows 的审查在真机上跑。
 */
function macTty(clock: ReturnType<typeof fakeClock>, echoMs: number) {
  const CAPACITY = 1022;
  let outside = "";
  let tty = "";
  let echoing = false;
  let corrupt = false;
  let read = "";
  let onOutput: () => void = () => undefined;
  const fill = (): void => {
    const room = CAPACITY - Buffer.byteLength(tty);
    if (room <= 0 || outside === "") return;
    const taken = Buffer.from(outside).subarray(0, room).toString();
    tty += taken;
    outside = outside.slice(taken.length);
    if (echoing) corrupt = true;
    clock.set(readBlock, 1);
  };
  const readBlock = (): void => {
    if (echoing || tty === "") return;
    const block = tty;
    tty = "";
    read += block;
    echoing = true;
    fill();
    clock.set(() => {
      echoing = false;
      onOutput();
      if (tty !== "") clock.set(readBlock, 1);
    }, echoMs);
  };
  return {
    write: (data: string) => {
      outside += data;
      fill();
    },
    listen: (run: () => void) => {
      onOutput = run;
    },
    corrupt: () => corrupt,
    read: () => read,
  };
}

describe("macOS 的条件（注入的模型）：一块回显出来之前不会再收到一块", () => {
  const text = `ssh -t -- host \\\n${"'printf abc def ghi' \\\n".repeat(700)}x`;

  it("前提：不经队列一次写下去，模型就坏", () => {
    const clock = fakeClock();
    const tty = macTty(clock, 2);
    tty.write(`${text}\r`);
    clock.tick(10_000);
    ok(tty.corrupt());
  });

  for (const echoMs of [1, 2, 4, 20, 40]) {
    it(`经队列（回显要 ${String(echoMs)} ms）：没坏，读到的一字不差，回车在最后`, () => {
      const clock = fakeClock();
      const tty = macTty(clock, echoMs);
      const queue = new WriteQueue(tty.write, clock);
      tty.listen(() => queue.output());
      queue.input(text);
      queue.input("\r");
      clock.tick(60_000);
      strictEqual(tty.corrupt(), false);
      strictEqual(tty.read(), `${text}\r`);
      ok(Buffer.byteLength(text) > 15_000);
    });
  }
});

/** 看源码字面：看不见换了名字或拆开取的写法（const w = pty.write、pty["write"]）、把 pty 交给别的文件再写；行为由 runtime-input.test.ts 跑 */
describe("守门：runtime 往 PTY 写字只经 WriteQueue", () => {
  const runtime = readSource(new URL("./runtime.ts", import.meta.url));

  it("runtime.ts 里 .write( 只有交给 WriteQueue 的那一处；input 经它；退出、杀掉时 drop", () => {
    deepStrictEqual(runtime.match(/\.write\(/g)?.length, 1);
    ok(runtime.includes("new WriteQueue((data) => pty.write(data))"));
    ok(/case "input":\s*\n\s*terminals\.get\(request\.terminalId\)\?\.writes\.input\(request\.data\);/.test(runtime));
    ok(/pty\.onExit\(\(\{ exitCode \}\) => \{\s*\n\s*writes\.drop\(\);/.test(runtime));
    ok(/function destroyTerminal[\s\S]*terminal\.writes\.drop\(\);/.test(runtime));
    ok(runtime.includes("writes.output()"));
  });

  it("队列没有按平台分的路；node-pty 只在 runtime.ts 里 import", () => {
    ok(!readSource(new URL("./write-queue.ts", import.meta.url)).includes("process.platform"));
    const inputCase = /case "input":[\s\S]*?return;/.exec(runtime)?.[0] ?? "";
    ok(inputCase !== "" && !inputCase.includes("platform"));
    const src = fileURLToPath(new URL("..", import.meta.url));
    const importers: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !name.endsWith(".test.ts") && /from "node-pty"/.test(readSource(path))) importers.push(relative(src, path).split(sep).join("/"));
      }
    };
    walk(src);
    deepStrictEqual(importers, ["terminal/runtime.ts"]);
  });
});
