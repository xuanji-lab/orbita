import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { LineCheckArgs, LineCheckResult } from "../../../../shared/remote-line.ts";
import type { CloudProbe } from "../../../../shared/remote-setup.ts";
import { autoLineStart, LineRuns, LineSlot, lineRunKey, type LineSlotState } from "./line-runs.ts";
import { lineCheckDue, startProgress, type JoinProgress, type JoinTarget } from "./join-flow.ts";

/** 每条测试最多等这么久：量的那一半坏了要几秒内失败，不挂住整套测试 */
const BOUND = { timeout: 2000 };

const GOOD: LineCheckResult = {
  ssh: "dev@box",
  kind: "direct",
  measuredAt: 1,
  outcome: "measured",
  readyMs: 300,
  sent: 10,
  failed: 0,
  timesMs: [40, 40, 40, 40, 40, 40, 40, 40, 40, 40],
  medianMs: 40,
  slowestMs: 40,
  end: "complete",
  tailscale: null,
  verdict: { band: "good", severe: false, cause: null, suggestions: [] },
};

function deferred(): { promise: Promise<LineCheckResult>; resolve: (value: LineCheckResult) => void; reject: (cause: unknown) => void } {
  let resolve: (value: LineCheckResult) => void = () => undefined;
  let reject: (cause: unknown) => void = () => undefined;
  const promise = new Promise<LineCheckResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 一个假的 lineCheck：记下每次调用，由测试决定什么时候回 */
function fakeCheck(): { check: (args: LineCheckArgs) => Promise<LineCheckResult>; calls: LineCheckArgs[]; pending: ReturnType<typeof deferred>[] } {
  const calls: LineCheckArgs[] = [];
  const pending: ReturnType<typeof deferred>[] = [];
  return {
    calls,
    pending,
    check: (args) => {
      calls.push(args);
      const next = deferred();
      pending.push(next);
      return next.promise;
    },
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function slotWith(runs: LineRuns): { slot: LineSlot; states: LineSlotState[] } {
  const states: LineSlotState[] = [];
  return { slot: new LineSlot(runs, (state) => states.push(state)), states };
}

describe("同一个目标还在量时再要，拿到的是同一次", () => {
  it("按地址与按 id 是两个目标；同一个只调一次 lineCheck", BOUND, async () => {
    const fake = fakeCheck();
    const runs = new LineRuns(fake.check);
    const a = runs.start({ ssh: "dev@box" });
    const b = runs.start({ ssh: "dev@box" });
    strictEqual(a, b);
    runs.start({ computerId: "box" });
    strictEqual(fake.calls.length, 2);
    strictEqual(runs.running({ ssh: "dev@box" }), a);
    deepStrictEqual([lineRunKey({ ssh: "dev@box" }), lineRunKey({ computerId: "box" })], ["ssh:dev@box", "id:box"]);
  });

  it("量完了就不再算在量；再要是新的一次", BOUND, async () => {
    const fake = fakeCheck();
    const runs = new LineRuns(fake.check);
    runs.start({ ssh: "dev@box" });
    fake.pending[0]?.resolve(GOOD);
    await flush();
    strictEqual(runs.running({ ssh: "dev@box" }), undefined);
    runs.start({ ssh: "dev@box" });
    strictEqual(fake.calls.length, 2);
  });

  it("失败了也不再算在量", BOUND, async () => {
    const fake = fakeCheck();
    const runs = new LineRuns(fake.check);
    runs.start({ ssh: "dev@box" }).catch(() => undefined);
    fake.pending[0]?.reject(new Error("ipc gone"));
    await flush();
    strictEqual(runs.running({ ssh: "dev@box" }), undefined);
  });
});

describe("一处显示：「再量一次」连按两下只量一次，迟到的结果不写回去", () => {
  it("连按两下：第二下不起新的，lineCheck 只调一次；量完了才能再按", BOUND, async () => {
    const fake = fakeCheck();
    const { slot, states } = slotWith(new LineRuns(fake.check));
    strictEqual(slot.measure({ ssh: "dev@box" }), true);
    strictEqual(slot.measure({ ssh: "dev@box" }), false);
    strictEqual(fake.calls.length, 1);
    strictEqual(states.at(-1)?.measuring, true);
    fake.pending[0]?.resolve(GOOD);
    await flush();
    deepStrictEqual(states.at(-1), { result: GOOD, measuring: false });
    strictEqual(slot.measure({ ssh: "dev@box" }), true);
    strictEqual(fake.calls.length, 2);
  });

  it("再量时上一次的结果还留着（界面据此决定「再量一次」留不留）", BOUND, async () => {
    const fake = fakeCheck();
    const { slot, states } = slotWith(new LineRuns(fake.check));
    slot.measure({ ssh: "dev@box" });
    fake.pending[0]?.resolve(GOOD);
    await flush();
    slot.measure({ ssh: "dev@box" });
    deepStrictEqual(states.at(-1), { result: GOOD, measuring: true });
  });

  it("离开 / 换了目标（reset）之后，正在量的那一次回来也不写进来", BOUND, async () => {
    const fake = fakeCheck();
    const { slot, states } = slotWith(new LineRuns(fake.check));
    slot.measure({ ssh: "dev@box" });
    slot.reset();
    const before = states.length;
    fake.pending[0]?.resolve(GOOD);
    await flush();
    strictEqual(states.length, before);
    deepStrictEqual(states.at(-1), { result: null, measuring: false });
    strictEqual(slot.measuring, false);
  });

  it("重开页面时接着等还在量的那一次（follow），量完照样写进来", BOUND, async () => {
    const fake = fakeCheck();
    const runs = new LineRuns(fake.check);
    const first = slotWith(runs);
    first.slot.measure({ ssh: "dev@box" });
    first.slot.reset();
    const second = slotWith(runs);
    const inflight = runs.running({ ssh: "dev@box" });
    ok(inflight !== undefined);
    second.slot.follow(inflight);
    strictEqual(second.slot.measure({ ssh: "dev@box" }), false);
    fake.pending[0]?.resolve(GOOD);
    await flush();
    deepStrictEqual(second.states.at(-1), { result: GOOD, measuring: false });
    strictEqual(fake.calls.length, 1);
  });

  it("接口抛错：算没量成（invalid），不卡在「正在量」", BOUND, async () => {
    const fake = fakeCheck();
    const { slot, states } = slotWith(new LineRuns(fake.check));
    slot.measure({ ssh: "dev@box" });
    fake.pending[0]?.reject(new Error("no handler"));
    await flush();
    deepStrictEqual(states.at(-1), { result: { outcome: "invalid", detail: "no handler" }, measuring: false });
  });

  it("上一次的结果（卡上先读的）晚到时不盖掉正在量的", BOUND, async () => {
    const fake = fakeCheck();
    const { slot, states } = slotWith(new LineRuns(fake.check));
    const last = deferred();
    slot.recall(last.promise);
    slot.measure({ computerId: "box" });
    last.resolve(GOOD);
    await flush();
    strictEqual(states.at(-1)?.measuring, true);
  });

  it("已经在接着等这一次（follow）时，上一次的结果才到：不盖掉、不收起转圈；量完写的是这一次", BOUND, async () => {
    const fake = fakeCheck();
    const runs = new LineRuns(fake.check);
    const { slot, states } = slotWith(runs);
    const inflight = runs.start({ computerId: "box" });
    slot.follow(inflight);
    const older: LineCheckResult = { ...GOOD, measuredAt: 0, medianMs: 90 };
    slot.recall(Promise.resolve(older));
    await flush();
    deepStrictEqual(states.at(-1), { result: null, measuring: true });
    strictEqual(slot.measuring, true);
    fake.pending[0]?.resolve(GOOD);
    await flush();
    deepStrictEqual(states.at(-1), { result: GOOD, measuring: false });
    ok(!states.some((state) => state.result === older));
  });

  it("上一次的结果先到：写进来", BOUND, async () => {
    const fake = fakeCheck();
    const { slot, states } = slotWith(new LineRuns(fake.check));
    slot.recall(Promise.resolve(GOOD));
    await flush();
    deepStrictEqual(states.at(-1), { result: GOOD, measuring: false });
    strictEqual(fake.calls.length, 0);
  });
});

describe("添加时那一次自己量", () => {
  it("到了时候才量、每个地址一次；目标没了从头算", () => {
    deepStrictEqual(autoLineStart(null, null, false), { start: false, started: null });
    deepStrictEqual(autoLineStart(null, "dev@box", false), { start: false, started: null });
    deepStrictEqual(autoLineStart(null, "dev@box", true), { start: true, started: "dev@box" });
    deepStrictEqual(autoLineStart("dev@box", "dev@box", true), { start: false, started: "dev@box" });
    deepStrictEqual(autoLineStart("dev@box", "dev@other", true), { start: true, started: "dev@other" });
    deepStrictEqual(autoLineStart("dev@box", null, true), { start: false, started: null });
  });

  const target: JoinTarget = { ssh: "dev@box", name: "box", fingerprints: [], invited: false, computerId: null };
  const reachable: CloudProbe = { reachable: true, me: null, people: [], home: "/home/dev", claudePath: null, python3: true, os: "linux", loginDirs: [], loginDir: null };
  const noKey: CloudProbe = { reachable: false, reason: "no-key", detail: "Permission denied (publickey)." };
  const at = (patch: Partial<JoinProgress>): JoinProgress => ({ ...startProgress(), target, ...patch });

  it("主机确认过、这一次也登进去了（第 4 步）才量；还没找到、还没确认、还不认得本机时不量", () => {
    strictEqual(lineCheckDue(startProgress()), false);
    strictEqual(lineCheckDue(at({ verified: null, outcome: { reachable: false, reason: "host-key", detail: "" } })), false);
    strictEqual(lineCheckDue(at({ verified: "known", admitted: false, outcome: noKey })), false);
    strictEqual(lineCheckDue(at({ verified: "known", admitted: true, outcome: reachable })), true);
    strictEqual(lineCheckDue(at({ verified: "invitation", admitted: true, outcome: { ...reachable, python3: false } })), true);
  });

  it("探得通但还没确认主机、或这一次还没登进去：都不在第 4 步，不量", () => {
    strictEqual(lineCheckDue(at({ verified: null, admitted: true, outcome: reachable })), false);
    strictEqual(lineCheckDue(at({ verified: "known", admitted: false, outcome: reachable })), false);
  });

  it("接着走一台旧的、还没探过时不量；主机指纹对不上时不量", () => {
    strictEqual(lineCheckDue(at({ verified: "known", admitted: true, outcome: null })), false);
    strictEqual(lineCheckDue(at({ verified: "known", admitted: true, outcome: reachable, mismatch: "differs" })), false);
  });
});
