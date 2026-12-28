import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LINE_CHECK_BUDGET_MS, LINE_ECHO_TIMEOUT_MS, LINE_READY_TIMEOUT_MS, type LineCheckDone, type TailscalePath } from "../../shared/remote-line.ts";
import { ECHO_COMMAND, ECHO_READY, lineCheckSshArgs, measureLine, type MeasureDeps, type MeasureTarget } from "./line-check.ts";
import { buildSshStreamArgs, type SshDuplex, type SshDuplexer, type SshStreamExit, type SshStreamRequest } from "./ssh-exec.ts";
import { POSIX_ONLY, makeTestRig } from "./test-rig.ts";

/** 计时器是假的时也有上限：setImmediate 不受 mock，转 200 圈还没落定就报错，不把整套测试挂住 */
async function settledSoon<T>(promise: Promise<T>, what: string): Promise<T> {
  let value: { v: T } | null = null;
  let failure: { e: unknown } | null = null;
  promise.then(
    (v) => (value = { v }),
    (e: unknown) => (failure = { e }),
  );
  for (let i = 0; i < 200 && value === null && failure === null; i += 1) await new Promise((resolve) => setImmediate(resolve));
  if (failure !== null) throw (failure as { e: unknown }).e;
  if (value === null) throw new Error(`${what} did not settle`);
  return (value as { v: T }).v;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * 假会话：readyAfter 毫秒后报「准备好」；每收到一行按 reply(第几行, 原行) 决定多少毫秒后回什么（null = 不回）。
 * exitAfterLines：收到这么多行之后会话断掉
 */
interface FakeScript {
  readyAfter?: number | null;
  reply?: (index: number, line: string) => { after: number; line: string } | null;
  exitBeforeReady?: Partial<SshStreamExit> & { after: number };
  exitAfterLines?: number;
}

interface FakeSession {
  duplex: SshDuplexer;
  writes: string[];
  requests: SshStreamRequest[];
  killed: () => boolean;
}

function fakeSession(script: FakeScript): FakeSession {
  const writes: string[] = [];
  const requests: SshStreamRequest[] = [];
  let killed = false;
  const duplex: SshDuplexer = (request): SshDuplex => {
    requests.push(request);
    let exited = false;
    const exit = (partial: Partial<SshStreamExit>): void => {
      if (exited) return;
      exited = true;
      request.onExit({ code: 0, signal: null, stderr: "", spawnError: null, killed, ...partial });
    };
    if (script.exitBeforeReady !== undefined) {
      const { after, ...rest } = script.exitBeforeReady;
      setTimeout(() => exit(rest), after);
    } else if (script.readyAfter !== null) {
      setTimeout(() => {
        if (!exited) {
          request.onLine("motd from a chatty profile");
          request.onLine(ECHO_READY);
        }
      }, script.readyAfter ?? 300);
    }
    return {
      kill: () => {
        killed = true;
        exit({ code: null, signal: "SIGTERM", killed: true });
      },
      write: (data) => {
        if (exited) return;
        const line = data.replace(/\n$/, "");
        const index = writes.length;
        writes.push(line);
        if (script.exitAfterLines !== undefined && writes.length >= script.exitAfterLines) {
          setTimeout(() => exit({ code: 255, stderr: "Connection to host closed by remote host." }), 1);
          return;
        }
        const answer = (script.reply ?? ((_i, original) => ({ after: 40, line: original })))(index, line);
        if (answer !== null) setTimeout(() => !exited && request.onLine(answer.line), answer.after);
      },
    };
  };
  return { duplex, writes, requests, killed: () => killed };
}

const DIRECT: MeasureTarget = { ssh: "dev@labbox", host: "labbox", kind: "direct" };
const TAILNET: MeasureTarget = { ssh: "dev@studio.example.ts.net", host: "studio.example.ts.net", kind: "tailscale" };

/** setTimeout 与 Date 都是假的：按缺省常量（2 / 10 / 30 秒）跑，不真等 */
function deps(t: TestContext, session: FakeSession, extra: Partial<MeasureDeps> = {}): MeasureDeps {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  return { duplex: session.duplex, tailscale: () => Promise.resolve({ path: "unknown" }), elapsed: () => Date.now(), clock: () => Date.now(), ...extra };
}

async function run(t: TestContext, promise: Promise<LineCheckDone>, totalMs: number, stepMs = 10): Promise<LineCheckDone> {
  let done: LineCheckDone | null = null;
  void promise.then((result) => (done = result));
  for (let at = 0; at <= totalMs && done === null; at += stepMs) {
    t.mock.timers.tick(stepMs);
    await flush();
  }
  await flush();
  if (done === null) throw new Error("measureLine did not finish");
  return done;
}

function measured(result: LineCheckDone): Extract<LineCheckDone, { outcome: "measured" }> {
  if (result.outcome !== "measured") throw new Error(`expected measured, got ${result.outcome}`);
  return result;
}

describe("十次来回（L2）", () => {
  test("都回来了：十次各自的毫秒、中位数、最慢、准备用了多久；远端命令是那段回声程序", async (t) => {
    const delays = [30, 50, 40, 60, 45, 35, 55, 42, 38, 90];
    const session = fakeSession({ readyAfter: 700, reply: (i, line) => ({ after: delays[i] ?? 0, line }) });
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session)), 5_000, 1));
    assert.equal(session.requests[0]?.command, ECHO_COMMAND);
    assert.equal(session.requests[0]?.target, "dev@labbox");
    assert.equal(result.readyMs, 700);
    assert.equal(result.sent, 10);
    assert.equal(result.failed, 0);
    assert.deepEqual(result.timesMs, delays);
    assert.equal(result.medianMs, 43.5);
    assert.equal(result.slowestMs, 90);
    assert.equal(result.end, "complete");
    assert.equal(result.tailscale, null);
    assert.equal(result.measuredAt, 1_000_000);
    assert.deepEqual(result.verdict, { band: "good", severe: false, cause: null, suggestions: [] });
    assert.equal(session.killed(), true, "the session is closed afterwards");
    assert.equal(new Set(session.writes).size, 10, "every echo line is distinct");
  });

  test("一行一行来：上一行回来之前不发下一行", async (t) => {
    const session = fakeSession({ readyAfter: 100, reply: (_i, line) => ({ after: 500, line }) });
    const promise = measureLine(DIRECT, deps(t, session));
    t.mock.timers.tick(100);
    await flush();
    assert.equal(session.writes.length, 1);
    t.mock.timers.tick(499);
    await flush();
    assert.equal(session.writes.length, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(session.writes.length, 2);
    await run(t, promise, 10_000);
  });

  test("迟到的回声：过了 2 秒算丢，晚到的那一行不记到下一次头上", async (t) => {
    const session = fakeSession({
      readyAfter: 100,
      reply: (i, line) => (i === 3 ? { after: LINE_ECHO_TIMEOUT_MS + 100, line } : i === 4 ? { after: 300, line } : { after: 20, line }),
    });
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session)), 10_000));
    assert.equal(result.failed, 1);
    assert.equal(result.timesMs[3], null);
    assert.equal(result.timesMs[4], 300, "the late echo of #3 arrives while #4 is waiting and must be ignored");
    assert.equal(result.sent, 10);
    assert.equal(result.verdict.band, "unstable");
  });

  test("刚好 2 秒内回来的算回来了", async (t) => {
    const session = fakeSession({ readyAfter: 100, reply: (i, line) => ({ after: i === 0 ? LINE_ECHO_TIMEOUT_MS - 10 : 20, line }) });
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session)), 10_000));
    assert.equal(result.failed, 0);
    assert.equal(result.timesMs[0], LINE_ECHO_TIMEOUT_MS - 10);
  });

  test("回的不是发的那一行（或别的行混进来）不算回来", async (t) => {
    const session = fakeSession({ readyAfter: 100, reply: (i, line) => ({ after: 20, line: i % 2 === 0 ? `${line}x` : line }) });
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session)), 20_000));
    assert.equal(result.failed, 5);
    assert.deepEqual(
      result.timesMs.map((time) => time === null),
      [true, false, true, false, true, false, true, false, true, false],
    );
    assert.equal(result.verdict.severe, true);
  });

  test("会话中途断了：断点之后的都算丢，sent 是真发出去的次数", async (t) => {
    const session = fakeSession({ readyAfter: 100, exitAfterLines: 4 });
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session)), 10_000));
    assert.equal(result.end, "dropped");
    assert.equal(result.sent, 4);
    assert.equal(result.failed, 7);
    assert.deepEqual(result.timesMs.slice(0, 3), [40, 40, 40]);
    assert.ok(result.timesMs.slice(3).every((time) => time === null));
    assert.equal(result.timesMs.length, 10);
  });

  test("准备不好：10 秒没准备好是 unreachable timeout，不是十次丢失", async (t) => {
    const session = fakeSession({ readyAfter: null });
    const started = 1_000_000;
    const result = await run(t, measureLine(DIRECT, deps(t, session)), 40_000, 50);
    assert.equal(result.outcome, "unreachable");
    if (result.outcome !== "unreachable") return;
    assert.equal(result.reason, "timeout");
    assert.equal(Date.now() - started >= LINE_READY_TIMEOUT_MS, true);
    assert.equal(Date.now() - started < LINE_READY_TIMEOUT_MS + 100, true);
    assert.equal(session.writes.length, 0);
    assert.equal(session.killed(), true);
  });

  test("连不上：用设置页「测试连接」的原因码", async (t) => {
    const cases: [Partial<SshStreamExit>, string][] = [
      [{ code: 255, stderr: "dev@labbox: Permission denied (publickey)." }, "no-key"],
      [{ code: 255, stderr: "No ED25519 host key is known for labbox and you have requested strict checking.\nHost key verification failed." }, "host-key"],
      [{ code: 255, stderr: "Connection timed out during banner exchange" }, "timeout"],
      [{ code: 255, stderr: "ssh: Could not resolve hostname labbox: Name or service not known" }, "not-found"],
      [{ code: null, spawnError: "spawn ssh ENOENT" }, "unknown"],
    ];
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    for (const [exit, reason] of cases) {
      const session = fakeSession({ exitBeforeReady: { after: 50, ...exit } });
      const promise = measureLine(DIRECT, { duplex: session.duplex, tailscale: () => Promise.resolve({ path: "unknown" }), elapsed: () => Date.now() });
      t.mock.timers.tick(60);
      await flush();
      const result = await promise;
      assert.equal(result.outcome, "unreachable", reason);
      if (result.outcome === "unreachable") assert.equal(result.reason, reason);
    }
  });

  test("连上了、回声程序没起来（没有 python3）：no-echo，带原话", async (t) => {
    const session = fakeSession({ exitBeforeReady: { after: 50, code: 127, stderr: "sh: 1: python3: not found\n" } });
    const result = await run(t, measureLine(DIRECT, deps(t, session)), 1_000);
    assert.deepEqual(result, { ssh: "dev@labbox", kind: "direct", measuredAt: 1_000_000, outcome: "no-echo", detail: "sh: 1: python3: not found" });
  });

  test("整个体检不超过 30 秒：最坏的情形（9.99 秒才准备好、十次全丢）也在 30 秒里收", async (t) => {
    const session = fakeSession({ readyAfter: LINE_READY_TIMEOUT_MS - 10, reply: () => null });
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session)), 40_000, 5));
    const took = Date.now() - 1_000_000;
    assert.ok(took <= LINE_CHECK_BUDGET_MS, `took ${String(took)} ms`);
    assert.ok(took >= LINE_READY_TIMEOUT_MS - 10 + 10 * LINE_ECHO_TIMEOUT_MS - 10, `took ${String(took)} ms`);
    assert.equal(result.failed, 10);
    assert.equal(result.verdict.severe, true);
  });

  test("到了总时限就收：没发的算丢，end 是 budget", async (t) => {
    const session = fakeSession({ readyAfter: 1_000, reply: (_i, line) => ({ after: 1_500, line }) });
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session, { budgetMs: 5_000 })), 10_000, 5));
    assert.equal(Date.now() - 1_000_000 <= 5_005, true);
    assert.equal(result.end, "budget");
    assert.deepEqual(result.timesMs, [1500, 1500, null, null, null, null, null, null, null, null]);
    assert.equal(result.sent, 3);
    assert.equal(session.killed(), true);
  });

  test("能停：停下回 cancelled、会话被关；还没开始就停的不起会话", async (t) => {
    const session = fakeSession({ readyAfter: 100, reply: (_i, line) => ({ after: 400, line }) });
    const controller = new AbortController();
    const d = deps(t, session);
    const promise = measureLine(DIRECT, d, controller.signal);
    t.mock.timers.tick(1_000);
    await flush();
    controller.abort();
    const result = await settledSoon(promise, "a cancelled check");
    assert.equal(result.outcome, "cancelled");
    assert.equal(session.killed(), true);
    const writesAtCancel = session.writes.length;
    t.mock.timers.tick(5_000);
    await flush();
    assert.equal(session.writes.length, writesAtCancel, "nothing is sent after cancel");

    const unused = fakeSession({});
    const early = new AbortController();
    early.abort();
    assert.equal((await settledSoon(measureLine(DIRECT, { ...d, duplex: unused.duplex }, early.signal), "a check cancelled before it started")).outcome, "cancelled");
    assert.equal(unused.requests.length, 0);
  });
});

describe("Tailscale 地址顺带看走的哪条路（L3 接到 L2）", () => {
  test("会话准备好后读一次，结果进结论：走了中转又慢 = tailscale-relayed", async (t) => {
    const asked: string[] = [];
    const relayed: TailscalePath = { path: "relayed", via: "derp", region: "fra" };
    const session = fakeSession({ readyAfter: 100, reply: (_i, line) => ({ after: 260, line }) });
    const d = deps(t, session, {
      tailscale: (host) => {
        asked.push(host);
        assert.equal(Date.now() - 1_000_000, 100, "asked once the session is ready, not before");
        return Promise.resolve(relayed);
      },
    });
    const result = measured(await run(t, measureLine(TAILNET, d), 10_000));
    assert.deepEqual(asked, ["studio.example.ts.net"]);
    assert.deepEqual(result.tailscale, relayed);
    assert.deepEqual(result.verdict, { band: "slow", severe: false, cause: "tailscale-relayed", suggestions: ["try-another-network", "use-relay"] });
  });

  test("不是 Tailscale 地址不读", async (t) => {
    let asked = 0;
    const session = fakeSession({ readyAfter: 100 });
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session, { tailscale: () => ((asked += 1), Promise.resolve({ path: "direct" })) })), 5_000));
    assert.equal(asked, 0);
    assert.equal(result.tailscale, null);
  });

  test("读 tailscale 卡住或出错：unknown，且不拖过 30 秒", async (t) => {
    const hang = fakeSession({ readyAfter: 100 });
    const hung = measured(await run(t, measureLine(TAILNET, deps(t, hang, { tailscale: () => new Promise<TailscalePath>(() => undefined) })), 40_000, 50));
    assert.deepEqual(hung.tailscale, { path: "unknown" });
    assert.ok(Date.now() - 1_000_000 <= LINE_CHECK_BUDGET_MS + 60);
    t.mock.timers.reset();
    const broken = fakeSession({ readyAfter: 100 });
    const failed = measured(await run(t, measureLine(TAILNET, deps(t, broken, { tailscale: () => Promise.reject(new Error("boom")) })), 5_000));
    assert.deepEqual(failed.tailscale, { path: "unknown" });
  });
});

describe("回声命令本身", () => {
  test("体检的 ssh 绝不自己接受主机密钥：StrictHostKeyChecking=yes 在目标之前，其余与侧栏的流同一套", () => {
    const args = lineCheckSshArgs("dev@labbox:2201", "/run/cm-x", ECHO_COMMAND);
    const at = args.indexOf("StrictHostKeyChecking=yes");
    assert.ok(at > 0, "StrictHostKeyChecking=yes is missing");
    assert.equal(args[at - 1], "-o");
    assert.ok(at < args.indexOf("--"), "the option must come before the target");
    assert.deepEqual(args.slice(at + 1), [...buildSshStreamArgs("dev@labbox:2201", "/run/cm-x"), ECHO_COMMAND]);
    assert.ok(!args.some((arg) => /accept-new|StrictHostKeyChecking=(no|off|ask)/i.test(arg)));
  });

  test("sh、cmd.exe、PowerShell 都当普通字符的：只有外层一对双引号，没有 $ ` \\ % & | < > ^", () => {
    assert.match(ECHO_COMMAND, /^python3 -u -c "exec\(bytes\.fromhex\('[0-9a-f]+'\)\.decode\(\)\)"$/);
    const inner = ECHO_COMMAND.slice(ECHO_COMMAND.indexOf('"') + 1, -1);
    assert.doesNotMatch(inner, /[$`\\"%&|<>^]/);
    assert.equal(ECHO_COMMAND.includes("helper-"), false);
  });

  test("真跑一遍（本机 sh + python3 扮演互联电脑）：十次都回来", { skip: POSIX_ONLY }, async (t) => {
    const rig = await makeTestRig();
    t.after(() => rig.cleanup());
    const result = await measureLine(DIRECT, { duplex: rig.stream, tailscale: () => Promise.resolve({ path: "unknown" }) });
    const done = measured(result);
    assert.equal(done.failed, 0, JSON.stringify(done));
    assert.equal(done.sent, 10);
    assert.equal(done.end, "complete");
    assert.ok(done.medianMs !== null && done.medianMs < LINE_ECHO_TIMEOUT_MS);
  });

  test("回声程序读到 stdin EOF 当场退；最多回 40 行", { skip: POSIX_ONLY }, async (t) => {
    const rig = await makeTestRig();
    t.after(() => rig.cleanup());
    const closed = await rig.exec({ target: "local", command: ECHO_COMMAND, stdin: "", timeoutMs: 5_000 });
    assert.equal(closed.timedOut, false);
    assert.equal(closed.code, 0);
    assert.equal(closed.stdout, `${ECHO_READY}\n`);
    const lines = Array.from({ length: 50 }, (_v, i) => `orbita-echo ${String(i)} abc`);
    const flood = await rig.exec({ target: "local", command: ECHO_COMMAND, stdin: `${lines.join("\n")}\n`, timeoutMs: 5_000 });
    assert.equal(flood.stdout, [ECHO_READY, ...lines.slice(0, 40)].map((line) => `${line}\n`).join(""));
  });

  test("远端没有 python3：no-echo", { skip: POSIX_ONLY }, async (t) => {
    const rig = await makeTestRig();
    t.after(() => rig.cleanup());
    await writeFile(join(rig.fakeBin, "python3"), "#!/bin/sh\necho 'python3: command not found' >&2\nexit 127\n", { mode: 0o755 });
    const result = await measureLine(DIRECT, { duplex: rig.stream, tailscale: () => Promise.resolve({ path: "unknown" }) });
    assert.equal(result.outcome, "no-echo", JSON.stringify(result));
  });
});

describe("来回一个一个报（V0）", () => {
  test("每回来一次（或丢一次）报一次：n 从 1 到 10，ms 与结果里的一样，丢了的是 null；报的时刻就是那一次回来的时刻", async (t) => {
    const delays = [30, 50, 40, 60, 45, 35, 55, 42, 38, 90];
    const session = fakeSession({ readyAfter: 100, reply: (i, line) => (i === 2 ? null : { after: delays[i] ?? 0, line }) });
    const seen: { n: number; ms: number | null; at: number }[] = [];
    const promise = measureLine(DIRECT, deps(t, session), undefined, (echo) => seen.push({ ...echo, at: Date.now() }));
    t.mock.timers.tick(100);
    await flush();
    t.mock.timers.tick(29);
    await flush();
    assert.equal(seen.length, 0, "nothing is reported before the first echo returns");
    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(seen.map(({ n, ms }) => ({ n, ms })), [{ n: 1, ms: 30 }]);
    const result = measured(await run(t, promise, 10_000));
    assert.deepEqual(
      seen.map((echo) => echo.n),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    assert.deepEqual(
      seen.map((echo) => echo.ms),
      result.timesMs,
    );
    assert.equal(seen[2]?.ms, null);
    assert.ok((seen[3]?.at ?? 0) - (seen[2]?.at ?? 0) >= 60, "each echo is reported when it arrives, not all at the end");
  });

  test("会话中途断了：断点之后补齐的几次也各报一次 null，一共 10 次", async (t) => {
    const session = fakeSession({ readyAfter: 100, exitAfterLines: 4 });
    const seen: (number | null)[] = [];
    const result = measured(await run(t, measureLine(DIRECT, deps(t, session), undefined, (echo) => seen.push(echo.ms)), 10_000));
    assert.equal(seen.length, 10);
    assert.deepEqual(seen, result.timesMs);
  });

  test("连不上：一次都不报", async (t) => {
    const session = fakeSession({ exitBeforeReady: { after: 50, code: 255, stderr: "ssh: connect to host labbox port 22: Connection refused" } });
    let count = 0;
    const result = await run(t, measureLine(DIRECT, deps(t, session), undefined, () => (count += 1)), 1_000);
    assert.equal(result.outcome, "unreachable");
    assert.equal(count, 0);
  });

  test("报的那一方抛错：照样量完", async (t) => {
    const session = fakeSession({ readyAfter: 100 });
    const result = measured(
      await run(
        t,
        measureLine(DIRECT, deps(t, session), undefined, () => {
          throw new Error("listener broke");
        }),
        10_000,
      ),
    );
    assert.equal(result.sent, 10);
    assert.equal(result.failed, 0);
  });
});
