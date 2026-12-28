import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { LineCheckDone, LineCompareResult } from "../../shared/remote-line.ts";
import type { CloudRoute } from "../../shared/remote-setup.ts";
import type { MeasureTarget } from "./line-check.ts";
import { LineCheckService, lineCheckHandlers, lineKey, linesOfComputer, type LineComputer } from "./line-service.ts";
import { readSource } from "../../shared/source-text.test-util.ts";

interface Pending {
  target: MeasureTarget;
  signal: AbortSignal;
  finish: (result: Partial<Extract<LineCheckDone, { outcome: "measured" }>>) => void;
}

/** 手动收尾的 measure：测试决定每一次什么时候、以什么结果量完 */
function manualMeasure(): { measure: (target: MeasureTarget, signal: AbortSignal) => Promise<LineCheckDone>; pending: Pending[]; started: string[] } {
  const pending: Pending[] = [];
  const started: string[] = [];
  const measure = (target: MeasureTarget, signal: AbortSignal): Promise<LineCheckDone> =>
    new Promise((resolve) => {
      started.push(target.ssh);
      const base = { ssh: target.ssh, kind: target.kind, measuredAt: 5 };
      signal.addEventListener("abort", () => resolve({ ...base, outcome: "cancelled" }), { once: true });
      pending.push({
        target,
        signal,
        finish: (patch) =>
          resolve({
            ...base,
            outcome: "measured",
            readyMs: 100,
            sent: 10,
            failed: 0,
            timesMs: [],
            medianMs: 50,
            slowestMs: 60,
            end: "complete",
            tailscale: null,
            verdict: { band: "good", severe: false, cause: null, suggestions: [] },
            ...patch,
          }),
      });
    });
  return { measure, pending, started };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * node --test 下一个永远不落定的 promise 不会被发现，整套测试就挂着：停与入参校验坏了的时候要在几秒里带着话失败
 */
function within<T>(promise: Promise<T>, what: string, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${String(ms)} ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

const BOUNDED = { timeout: 10_000 };

const RELAY_ROUTE: CloudRoute = { kind: "relay", address: "alex@relay.example.net:2222", relay: { host: "relay.example.net", port: 2222, account: "tunnel" } };
const COMPUTERS: Record<string, LineComputer> = {
  "mac-mini": { ssh: "alex@mac-mini", route: RELAY_ROUTE },
  studio: { ssh: "dev@studio", route: { kind: "tailscale", address: "dev@studio.example.ts.net" } },
  labbox: { ssh: "dev@labbox", route: null },
};

function service(measure: (target: MeasureTarget, signal: AbortSignal) => Promise<LineCheckDone>): LineCheckService {
  return new LineCheckService({ computer: (id) => Promise.resolve(COMPUTERS[id] ?? null), measure });
}

describe("一台电脑有哪几条线路", () => {
  test("本机记着的地址在前；记下的线路是另一个地址就再加一条，种类按地址与记下的线路定", () => {
    assert.deepEqual(linesOfComputer(COMPUTERS["mac-mini"] as LineComputer), [
      { ssh: "alex@mac-mini", host: "mac-mini", kind: "direct" },
      { ssh: "alex@relay.example.net:2222", host: "relay.example.net", kind: "relay" },
    ]);
    assert.deepEqual(linesOfComputer(COMPUTERS["studio"] as LineComputer), [
      { ssh: "dev@studio", host: "studio", kind: "direct" },
      { ssh: "dev@studio.example.ts.net", host: "studio.example.ts.net", kind: "tailscale" },
    ]);
    assert.deepEqual(linesOfComputer({ ssh: "dev@labbox", route: null }), [{ ssh: "dev@labbox", host: "labbox", kind: "direct" }]);
  });

  test("本机连的就是记下的中转站：只一条，种类是 relay；同一个地址换个写法不重复", () => {
    assert.deepEqual(linesOfComputer({ ssh: "alex@relay.example.net:2222", route: RELAY_ROUTE }), [
      { ssh: "alex@relay.example.net:2222", host: "relay.example.net", kind: "relay" },
    ]);
    assert.deepEqual(linesOfComputer({ ssh: "dev@Studio.Example.ts.net:22", route: { kind: "tailscale", address: "dev@studio.example.ts.net" } }).length, 1);
    assert.equal(lineKey("dev@labbox"), lineKey("dev@labbox:22"));
    assert.notEqual(lineKey("dev@labbox"), lineKey("dev@labbox:2201"));
    assert.notEqual(lineKey("dev@labbox"), lineKey("ops@labbox"));
  });
});

describe("体检的入口（L5）", BOUNDED, () => {
  test("同一个地址正在量时再问：拿到的是正在量的那一次，不另起", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    const first = handlers.check({ ssh: "dev@labbox" });
    const second = handlers.check({ ssh: "dev@labbox:22" });
    const byId = handlers.check({ computerId: "labbox" });
    await tick();
    assert.deepEqual(m.started, ["dev@labbox"]);
    m.pending[0]?.finish({ medianMs: 77 });
    const [a, b, c] = await Promise.all([first, second, byId]);
    assert.equal(a.outcome === "measured" && a.medianMs, 77);
    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
    void handlers.check({ ssh: "dev@labbox" });
    await tick();
    assert.equal(m.started.length, 2, "once finished, the next call measures again");
  });

  test("按 id 量的是本机记着的那个地址；中转站标记跟着走", async () => {
    const m = manualMeasure();
    const s = service(m.measure);
    void s.check({ computerId: "mac-mini" });
    void s.check({ ssh: "alex@relay.example.net:2222", relay: true });
    await tick();
    assert.deepEqual(
      m.pending.map((p) => [p.target.ssh, p.target.kind]).sort(),
      [
        ["alex@mac-mini", "direct"],
        ["alex@relay.example.net:2222", "relay"],
      ],
    );
  });

  test("不认识的 id：invalid，不量；不合格的入参当场拒", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    assert.deepEqual(await within(handlers.check({ computerId: "nope" }), "check of an unknown id"), { outcome: "invalid", detail: "no linked computer with id nope" });
    await assert.rejects(within(handlers.check({ ssh: "dev@host;rm" }), "check of a bad address"), /invalid line-check args/);
    await assert.rejects(within(handlers.check({ computerId: "labbox", ssh: "dev@labbox" }), "check with both an id and an address"), /invalid line-check args/);
    await assert.rejects(within(handlers.check({}), "check with neither"), /invalid line-check args/);
    await assert.rejects(within(handlers.cancel({ computerId: "labbox", ssh: "dev@labbox" }), "cancel with both"), /invalid line-check args/);
    await assert.rejects(within(handlers.compare({ ssh: "dev@labbox" }), "compare by address"), /invalid line-compare args/);
    await assert.rejects(within(handlers.cancel(null), "cancel with null"), /invalid line-check args/);
    assert.deepEqual(m.started, []);
  });

  test("停：正在量的回 cancelled，cancel 回 true；没在量的回 false", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    const running = handlers.check({ computerId: "labbox" });
    await tick();
    assert.equal(await within(handlers.cancel({ ssh: "dev@labbox" }), "cancel"), true);
    assert.equal((await within(running, "the cancelled check")).outcome, "cancelled");
    assert.equal(await within(handlers.cancel({ ssh: "dev@labbox" }), "second cancel"), false);
  });

  test("最近一次的结果只在内存里，按地址或 id 都能读到", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    assert.deepEqual(await handlers.last({ computerId: "labbox" }), { check: null, compare: null });
    const running = handlers.check({ ssh: "dev@labbox" });
    await tick();
    m.pending[0]?.finish({ failed: 2 });
    const result = await running;
    assert.deepEqual((await handlers.last({ computerId: "labbox" })).check, result);
    assert.deepEqual((await handlers.last({ ssh: "dev@labbox:22" })).check, result);
  });
});

describe("比几条线路（L6）", BOUNDED, () => {
  test("一条接一条量（上一条量完才开始下一条），量完排好序一起给，每条带自己的结论", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    const compare = handlers.compare({ computerId: "mac-mini" });
    await tick();
    assert.deepEqual(m.started, ["alex@mac-mini"]);
    m.pending[0]?.finish({ failed: 4, medianMs: 95, verdict: { band: "unstable", severe: true, cause: null, suggestions: ["use-relay"] } });
    await tick();
    await tick();
    assert.deepEqual(m.started, ["alex@mac-mini", "alex@relay.example.net:2222"]);
    m.pending[1]?.finish({ medianMs: 180, verdict: { band: "ok", severe: false, cause: null, suggestions: [] } });
    const result = await compare;
    assert.equal(result.outcome, "compared");
    if (result.outcome !== "compared") return;
    assert.equal(result.computerId, "mac-mini");
    assert.deepEqual(
      result.lines.map((line) => [line.rank, line.ssh, line.kind, line.outcome === "measured" ? line.verdict.band : line.outcome]),
      [
        [1, "alex@relay.example.net:2222", "relay", "ok"],
        [2, "alex@mac-mini", "direct", "unstable"],
      ],
    );
    assert.deepEqual((await handlers.last({ computerId: "mac-mini" })).compare, result);
  });

  test("同一台正在比时再问：拿到的是正在比的那一次；比的过程中单独量其中一条也共用", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    const a = handlers.compare({ computerId: "studio" });
    const b = handlers.compare({ computerId: "studio" });
    const single = handlers.check({ ssh: "dev@studio" });
    await tick();
    assert.deepEqual(m.started, ["dev@studio"]);
    m.pending[0]?.finish({});
    await tick();
    await tick();
    m.pending[1]?.finish({});
    const [x, y] = await within(Promise.all([a, b]), "both compares");
    assert.deepEqual(x, y);
    assert.equal(m.started.length, 2);
    assert.equal((await within(single, "the single check")).outcome, "measured");
  });

  test("第一条量完、第二条在量时又问同一台：还是那一次对比，不从头再量第一条", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    const a = handlers.compare({ computerId: "studio" });
    await tick();
    m.pending[0]?.finish({ medianMs: 61 });
    await tick();
    await tick();
    assert.deepEqual(m.started, ["dev@studio", "dev@studio.example.ts.net"]);
    const b = handlers.compare({ computerId: "studio" });
    await tick();
    await tick();
    assert.deepEqual(m.started, ["dev@studio", "dev@studio.example.ts.net"], "a second compare must not start its own round");
    m.pending[1]?.finish({ medianMs: 40 });
    const [x, y] = await within(Promise.all([a, b]), "both compares");
    assert.deepEqual(y, x);
    assert.equal(m.started.length, 2);
  });

  test("按 id 停：正在量的那条停下，后面的不再量、记成 cancelled，仍排在最后", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    const compare = handlers.compare({ computerId: "studio" });
    await tick();
    assert.equal(await within(handlers.cancel({ computerId: "studio" }), "cancel"), true);
    const result: LineCompareResult = await within(compare, "the cancelled compare");
    assert.equal(m.started.length, 1);
    assert.equal(result.outcome, "compared");
    if (result.outcome === "compared") assert.deepEqual(result.lines.map((line) => line.outcome), ["cancelled", "cancelled"]);
  });

  test("按 id 停时在量的是第二条（不是这台平时那个地址）：那一条也当场停下", async () => {
    const m = manualMeasure();
    const handlers = lineCheckHandlers(service(m.measure));
    const compare = handlers.compare({ computerId: "mac-mini" });
    await tick();
    m.pending[0]?.finish({ medianMs: 30 });
    await tick();
    await tick();
    assert.deepEqual(m.started, ["alex@mac-mini", "alex@relay.example.net:2222"]);
    assert.equal(await within(handlers.cancel({ computerId: "mac-mini" }), "cancel"), true);
    assert.equal(m.pending[1]?.signal.aborted, true, "the in-flight relay check must be told to stop");
    const result = await within(compare, "the cancelled compare");
    assert.equal(result.outcome, "compared");
    if (result.outcome === "compared") {
      assert.deepEqual(
        result.lines.map((line) => [line.ssh, line.outcome]),
        [
          ["alex@mac-mini", "measured"],
          ["alex@relay.example.net:2222", "cancelled"],
        ],
      );
    }
  });

  test("不认识的电脑：invalid", async () => {
    const m = manualMeasure();
    assert.deepEqual(await lineCheckHandlers(service(m.measure)).compare({ computerId: "nope" }), { outcome: "invalid", detail: "no linked computer with id nope" });
  });
});

describe("什么都不出本机（L8）", () => {
  test("体检的几个文件不写文件、不发网络请求", async () => {
    for (const file of ["line-check.ts", "line-service.ts", "line-fixture.ts", "tailscale-status.ts"]) {
      const source = readSource(join(import.meta.dirname, file));
      assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|writeJsonAtomic|fetch\(|node:https?|node:net|node:dgram/, file);
    }
  });
});
