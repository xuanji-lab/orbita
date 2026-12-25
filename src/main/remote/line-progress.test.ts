import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { LineCheckDone, LineProgressBody, LineProgressEvent } from "../../shared/remote-line.ts";
import type { LineEcho, MeasureTarget } from "./line-check.ts";
import { LineCheckService, lineCheckHandlers, progressSinkOf, type LineComputer } from "./line-service.ts";

/** 每条线路的十次来回由测试一拍一拍放出来；放完给结果 */
interface Gate {
  target: MeasureTarget;
  echo: (ms: number | null) => void;
  finish: () => void;
  signal: AbortSignal;
}

function measuredOf(target: MeasureTarget, times: (number | null)[]): LineCheckDone {
  return {
    ssh: target.ssh,
    kind: target.kind,
    measuredAt: 1,
    outcome: "measured",
    readyMs: 10,
    sent: 10,
    failed: times.filter((time) => time === null).length,
    timesMs: times,
    medianMs: 40,
    slowestMs: 40,
    end: "complete",
    tailscale: null,
    verdict: { band: "good", severe: false, cause: null, suggestions: [] },
  };
}

function rig(computer: LineComputer = { ssh: "dev@labbox", route: null, lines: [{ kind: "direct", address: "dev@labbox" }, { kind: "tailscale", address: "dev@labbox.example.ts.net" }] }): {
  service: LineCheckService;
  gates: Gate[];
} {
  const gates: Gate[] = [];
  const service = new LineCheckService({
    computer: async (id) => (id === "c1" ? computer : null),
    measure: (target, signal, onEcho: (echo: LineEcho) => void) =>
      new Promise<LineCheckDone>((resolve) => {
        const times: (number | null)[] = [];
        signal.addEventListener("abort", () => resolve({ ssh: target.ssh, kind: target.kind, measuredAt: 1, outcome: "cancelled" }), { once: true });
        gates.push({
          target,
          signal,
          echo: (ms) => {
            times.push(ms);
            onEcho({ n: times.length, ms });
          },
          finish: () => resolve(measuredOf(target, [...times])),
        });
      }),
  });
  return { service, gates };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function brief(event: LineProgressBody): string {
  if (event.type === "start") return `start ${String(event.line)}/${String(event.lines)} ${event.ssh} ${event.kind}`;
  if (event.type === "echo") return `echo ${String(event.line)} ${String(event.n)} ${String(event.ms)}`;
  if (event.type === "done") return `done ${String(event.line)} ${event.result.outcome}`;
  if (event.type === "tried") return `tried ${String(event.line)} ${event.result.outcome}`;
  return `end${event.cancelled ? " cancelled" : ""}`;
}

async function gateAt(gates: Gate[], index: number): Promise<Gate> {
  for (let i = 0; i < 50 && gates[index] === undefined; i += 1) await flush();
  const gate = gates[index];
  assert.ok(gate !== undefined, `measurement ${String(index)} never started`);
  return gate;
}

const TIMES: (number | null)[] = [40, 41, null, 43, 44, 45, null, 47, 48, 49];

describe("一条线路的进度", () => {
  test("开始（量的地址就是连的地址）→ 十次来回一个一个 → 结果（就是 invoke 回的那一个）→ end", async () => {
    const { service, gates } = rig();
    const events: LineProgressBody[] = [];
    const promise = service.check({ ssh: "dev@labbox" }, (event) => events.push(event));
    const gate = await gateAt(gates, 0);
    assert.deepEqual(events.map(brief), ["start 0/1 dev@labbox direct"]);
    gate.echo(40);
    assert.equal(events.length, 2, "an echo is forwarded as soon as it arrives");
    for (const time of TIMES.slice(1)) gate.echo(time);
    gate.finish();
    const result = await promise;
    assert.deepEqual(events.map(brief), [
      "start 0/1 dev@labbox direct",
      ...TIMES.map((time, index) => `echo 0 ${String(index + 1)} ${String(time)}`),
      "done 0 measured",
      "end",
    ]);
    const done = events.at(-2);
    assert.ok(done !== undefined && done.type === "done");
    assert.equal(done.result, result);
  });

  test("同一条正在量时又来一次（另一个调用方）：只量一次，后来的先补上已回来的，两边各收一整份、各自收尾", async () => {
    const { service, gates } = rig();
    const first: string[] = [];
    const second: string[] = [];
    const a = service.check({ ssh: "dev@labbox" }, (event) => first.push(brief(event)));
    const gate = await gateAt(gates, 0);
    gate.echo(40);
    gate.echo(41);
    gate.echo(null);
    const b = service.check({ ssh: "dev@labbox" }, (event) => second.push(brief(event)));
    await flush();
    for (const time of TIMES.slice(3)) gate.echo(time);
    gate.finish();
    await Promise.all([a, b]);
    assert.equal(gates.length, 1);
    assert.deepEqual(second, first);
    assert.equal(first.filter((line) => line.startsWith("echo")).length, 10);
  });

  test("停下：结果是 cancelled，end 说停了，之后不再有事件", async () => {
    const { service, gates } = rig();
    const events: string[] = [];
    const promise = service.check({ ssh: "dev@labbox" }, (event) => events.push(brief(event)));
    const gate = await gateAt(gates, 0);
    gate.echo(40);
    assert.equal(await service.cancel({ ssh: "dev@labbox" }), true);
    const result = await promise;
    assert.equal(result.outcome, "cancelled");
    gate.echo(41);
    assert.deepEqual(events, ["start 0/1 dev@labbox direct", "echo 0 1 40", "done 0 cancelled", "end cancelled"]);
  });

  test("不给 sink：结果一样，一个事件都没有", async () => {
    const { service, gates } = rig();
    const promise = service.check({ ssh: "dev@labbox" });
    const gate = await gateAt(gates, 0);
    for (const time of TIMES) gate.echo(time);
    gate.finish();
    assert.equal((await promise).outcome, "measured");
  });

  test("地址不对：invalid，照样以 end 收尾", async () => {
    const { service } = rig();
    const events: string[] = [];
    const result = await service.check({ computerId: "missing" }, (event) => events.push(brief(event)));
    assert.equal(result.outcome, "invalid");
    assert.deepEqual(events, ["end"]);
  });
});

describe("一台的几条线路一起比的进度", () => {
  test("按顺序一条量完才量下一条，事件说是第几条；最后 end", async () => {
    const { service, gates } = rig();
    const events: string[] = [];
    const promise = service.compare({ computerId: "c1" }, (event) => events.push(brief(event)));
    const first = await gateAt(gates, 0);
    for (const time of TIMES) first.echo(time);
    await flush();
    assert.equal(gates.length, 1, "the second line is not started before the first one is done");
    first.finish();
    const second = await gateAt(gates, 1);
    for (const time of TIMES) second.echo(time);
    second.finish();
    const result = await promise;
    assert.equal(result.outcome, "compared");
    assert.deepEqual(events, [
      "start 0/2 dev@labbox direct",
      ...TIMES.map((time, index) => `echo 0 ${String(index + 1)} ${String(time)}`),
      "done 0 measured",
      "start 1/2 dev@labbox.example.ts.net tailscale",
      ...TIMES.map((time, index) => `echo 1 ${String(index + 1)} ${String(time)}`),
      "done 1 measured",
      "end",
    ]);
  });

  test("另一个窗口在比到一半时也来比同一台：拿到同一次，先补齐已经发生的", async () => {
    const { service, gates } = rig();
    const a: string[] = [];
    const b: string[] = [];
    const one = service.compare({ computerId: "c1" }, (event) => a.push(brief(event)));
    const first = await gateAt(gates, 0);
    for (const time of TIMES) first.echo(time);
    first.finish();
    const second = await gateAt(gates, 1);
    second.echo(40);
    const two = service.compare({ computerId: "c1" }, (event) => b.push(brief(event)));
    for (const time of TIMES.slice(1)) second.echo(time);
    second.finish();
    await Promise.all([one, two]);
    assert.deepEqual(b, a);
    assert.equal(gates.length, 2);
  });

  test("停下：正在量的那条 cancelled，后面的不量、也各有开始与 cancelled，end 说停了", async () => {
    const { service, gates } = rig();
    const events: string[] = [];
    const promise = service.compare({ computerId: "c1" }, (event) => events.push(brief(event)));
    const first = await gateAt(gates, 0);
    first.echo(40);
    await service.cancel({ computerId: "c1" });
    await promise;
    assert.equal(gates.length, 1);
    assert.deepEqual(events, [
      "start 0/2 dev@labbox direct",
      "echo 0 1 40",
      "done 0 cancelled",
      "start 1/2 dev@labbox.example.ts.net tailscale",
      "done 1 cancelled",
      "end cancelled",
    ]);
  });
});

describe("出错时也只收尾一次", () => {
  const computer: LineComputer = { ssh: "dev@labbox", route: null, lines: [{ kind: "direct", address: "dev@labbox" }, { kind: "tailscale", address: "dev@labbox.example.ts.net" }] };
  const failing = (part: "computer" | "measure"): LineCheckService =>
    new LineCheckService({
      computer: async () => {
        if (part === "computer") throw new Error("config unreadable");
        return computer;
      },
      measure: async (target) => {
        if (part === "measure") throw new Error("spawn failed");
        return measuredOf(target, TIMES);
      },
    });

  for (const part of ["computer", "measure"] as const) {
    test(`体检：${part} 出错 → 照样抛，事件以一个 end 收尾`, async () => {
      const events: LineProgressBody[] = [];
      await assert.rejects(failing(part).check({ computerId: "c1" }, (event) => events.push(event)));
      const ends = events.filter((event) => event.type === "end");
      assert.deepEqual(ends, [{ type: "end", cancelled: false }]);
      assert.equal(events.at(-1)?.type, "end");
    });

    test(`对比：${part} 出错 → 照样抛，两个调用方各收一个 end`, async () => {
      const service = failing(part);
      const one: LineProgressBody[] = [];
      const two: LineProgressBody[] = [];
      const first = service.compare({ computerId: "c1" }, (event) => one.push(event));
      const second = service.compare({ computerId: "c1" }, (event) => two.push(event));
      await assert.rejects(first);
      await assert.rejects(second);
      for (const events of [one, two]) {
        assert.deepEqual(events.filter((event) => event.type === "end"), [{ type: "end", cancelled: false }]);
        assert.equal(events.at(-1)?.type, "end");
      }
    });
  }
});

describe("通道：只发给发起的那个窗口，按 run 分开", () => {
  test("带了 run 的每个事件都盖上它；没带的一个都不发；两次各带各的", async () => {
    const { service, gates } = rig();
    const handlers = lineCheckHandlers(service);
    const sent: LineProgressEvent[] = [];
    const send = (event: LineProgressEvent): void => {
      sent.push(event);
    };
    const quiet = handlers.check({ ssh: "dev@labbox" }, send);
    const gate = await gateAt(gates, 0);
    for (const time of TIMES) gate.echo(time);
    gate.finish();
    await quiet;
    assert.equal(sent.length, 0);

    const one = handlers.check({ ssh: "dev@labbox", run: "one" }, send);
    const two = handlers.check({ ssh: "dev@labbox.example.ts.net", run: "two" }, send);
    const g1 = await gateAt(gates, 1);
    const g2 = await gateAt(gates, 2);
    for (const time of TIMES) {
      g1.echo(time);
      g2.echo(time);
    }
    g1.finish();
    g2.finish();
    await Promise.all([one, two]);
    const ofRun = (run: string): LineProgressEvent[] => sent.filter((event) => event.run === run);
    assert.equal(ofRun("one").length, 13);
    assert.equal(ofRun("two").length, 13);
    assert.ok(ofRun("one").every((event) => event.type !== "start" || event.ssh === "dev@labbox"));
    assert.ok(ofRun("two").every((event) => event.type !== "start" || event.ssh === "dev@labbox.example.ts.net"));
    assert.equal(sent.length, 26);
  });

  test("不合格的 run：入参不收，一个事件都不发", async () => {
    const computer: LineComputer = { ssh: "dev@labbox", route: null, lines: [{ kind: "direct", address: "dev@labbox" }] };
    const service = new LineCheckService({
      computer: async (id) => (id === "c1" ? computer : null),
      measure: async (target) => measuredOf(target, TIMES),
    });
    const handlers = lineCheckHandlers(service);
    const sent: LineProgressEvent[] = [];
    await assert.rejects(handlers.check({ ssh: "dev@labbox", run: "has space" }, (event) => sent.push(event)));
    await assert.rejects(handlers.compare({ computerId: "c1", run: "" }, (event) => sent.push(event)));
    assert.equal(sent.length, 0);
  });

  test("progressSinkOf：没有 run 或没有发送的地方就没有 sink", () => {
    assert.equal(progressSinkOf(undefined, () => undefined), undefined);
    assert.equal(progressSinkOf("r", undefined), undefined);
    const got: LineProgressEvent[] = [];
    progressSinkOf("r", (event) => got.push(event))?.({ type: "end", cancelled: false });
    assert.deepEqual(got, [{ type: "end", cancelled: false, run: "r" }]);
  });
});
