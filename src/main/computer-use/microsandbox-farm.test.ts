/**
 * PR2-2/3/4/5：Farm 的分配、生命周期、准入与孤儿对账。
 *
 * 全部用假 runner + 假 provider：不起 VM、不 spawn msb。断言的是「命令怎么落」、
 * 「Registry 怎么变」、「对账给出什么结论」——真实双实例与清理在真机验收里另测。
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SANDBOX_INSTANCE_BYTES,
  sessionDesktopKey,
  type ComputerUseStartResult,
  type ComputerUseStopResult,
  type ComputerUseViewerResult,
  type SandboxInstanceRow,
  type SandboxStatus,
} from "../../shared/computer-use.ts";
import type { MicrosandboxInstanceRef } from "./microsandbox.ts";
import { createFakeLane } from "./fake-lane.test-util.ts";
import type { SandboxProvider } from "./provider.ts";
import {
  MICROSANDBOX_DEFAULT_SESSION_KEY,
  MicrosandboxFarm,
  parseMsbInspection,
  parseMsbList,
  type FarmProvider,
} from "./microsandbox-farm.ts";
import type { MsbResult, MsbRunOptions, MsbRunner } from "./microsandbox-msb.ts";
import { createMicrosandboxDiagnostics } from "./microsandbox-diagnostics.ts";
import type {
  MicrosandboxDiagnosticEvent,
  MicrosandboxDiagnostics,
} from "./microsandbox-diagnostics.ts";
import type { SandboxRegistryRecord } from "./sandbox-registry.ts";

const GB = 1024 ** 3;

interface FakeEntry {
  status: string;
  ports?: { bridge: number; viewer: number };
}

/** 假 msb：list / inspect / remove / stop / exec 的行为都能摆布 */
class FakeMsb implements MsbRunner {
  readonly calls: string[][] = [];
  readonly entries = new Map<string, FakeEntry>();
  failList = false;
  /** remove 回 0 但实例其实还在（版本差异回归） */
  keepAfterRemove = false;

  async run(args: readonly string[], options?: MsbRunOptions): Promise<MsbResult> {
    void options;
    this.calls.push([...args]);
    // remove/stop 带 --force，名字是最后一个参数；inspect <name> 是第二个
    const name = args[0] === "inspect" ? (args[1] ?? "") : (args[args.length - 1] ?? "");
    if (args[0] === "list") {
      if (this.failList) return { ok: false, code: 1, stdout: "", stderr: "list failed", timedOut: false, ms: 1 };
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify(
          [...this.entries].map(([entryName, entry]) => ({ name: entryName, status: entry.status })),
        ),
        stderr: "",
        timedOut: false,
        ms: 1,
      };
    }
    if (args[0] === "inspect") {
      const entry = this.entries.get(name);
      if (entry === undefined) return { ok: false, code: 1, stdout: "", stderr: "sandbox not found", timedOut: false, ms: 1 };
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({
          status: entry.status,
          active_config: {
            network: {
              ports: [
                { guest_port: 15311, host_bind: "127.0.0.1", host_port: entry.ports?.bridge ?? 52001, protocol: "tcp" },
                { guest_port: 6080, host_bind: "127.0.0.1", host_port: entry.ports?.viewer ?? 52002, protocol: "tcp" },
              ],
            },
          },
        }),
        stderr: "",
        timedOut: false,
        ms: 1,
      };
    }
    if (args[0] === "remove") {
      if (!this.keepAfterRemove) this.entries.delete(name);
      return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, ms: 1 };
    }
    if (args[0] === "stop") {
      const entry = this.entries.get(name);
      if (entry !== undefined) entry.status = "Stopped";
      return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, ms: 1 };
    }
    return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, ms: 1 };
  }

  count(kind: string): number {
    return this.calls.filter((args) => args[0] === kind).length;
  }
}

class FakeProvider implements FarmProvider {
  readonly instanceId: string;
  ref: MicrosandboxInstanceRef;
  state: SandboxStatus = { state: "off" };
  /** PR3：同一件 provider 的车道面（按会话路由的测试用它验「落到哪台」） */
  sandbox?: SandboxProvider;
  starts = 0;
  stops = 0;
  destroys = 0;
  readonly adoptCalls: Array<{ running: boolean }> = [];
  failStart = false;

  constructor(input: { instanceId: string; ref: MicrosandboxInstanceRef }) {
    this.instanceId = input.instanceId;
    this.ref = input.ref;
  }

  async start(): Promise<ComputerUseStartResult> {
    this.starts += 1;
    if (this.failStart) {
      this.state = { state: "error", message: "boom", backend: "microsandbox" };
      return { ok: false, error: "boom" };
    }
    this.state = { state: "running", startedAt: Date.now(), bridgeVersion: "fake", backend: "microsandbox" };
    return { ok: true };
  }

  async stop(): Promise<ComputerUseStopResult> {
    this.stops += 1;
    this.state = { state: "off" };
    return { ok: true };
  }

  async destroy(): Promise<ComputerUseStopResult> {
    this.destroys += 1;
    this.state = { state: "off" };
    return { ok: true };
  }

  status(): SandboxStatus {
    return this.state;
  }

  async openViewer(): Promise<ComputerUseViewerResult> {
    return { ok: true, url: "http://127.0.0.1:1/vnc.html?ticket=x", expiresAt: Date.now() + 30_000 };
  }

  adoptInstance(ref: MicrosandboxInstanceRef, options: { running: boolean }): void {
    this.ref = ref;
    this.adoptCalls.push(options);
  }

  dispose(): void {
    // 无资源
  }
}

interface Harness {
  farm: MicrosandboxFarm;
  msb: FakeMsb;
  providers: FakeProvider[];
  diag: FakeDiagnostics;
  file: string;
  dir: string;
}

/** 诊断日志的假件：只收事件，不落盘（单测不往真实 APPDATA 里写） */
class FakeDiagnostics implements MicrosandboxDiagnostics {
  readonly events: MicrosandboxDiagnosticEvent[] = [];
  record(event: MicrosandboxDiagnosticEvent): void {
    this.events.push(event);
  }
  async flush(): Promise<void> {
    // 无队列
  }
  actions(): string[] {
    return this.events.map((event) => event.action);
  }
}

interface HarnessOptions {
  memory?: { totalBytes: number; availableBytes: number };
  maxInstances?: number;
  seed?: SandboxRegistryRecord | SandboxRegistryRecord[];
  names?: string[];
  /** `pickPort` 每次调用的延迟（模拟真实的 listen(0)）：并发准入竞态必须在这个窗口里成立 */
  pickPortDelayMs?: number;
  /** 造出 provider 后摆布它（例如让头一台启动失败） */
  configureProvider?: (provider: FakeProvider) => void;
  /** PR3：给每台 provider 挂一个车道面（按会话路由的断言要看「哪个假件收到了动作」） */
  lane?: (provider: FakeProvider) => SandboxProvider;
  /** 状态推送（设置页那一端）：对账/迁移后应当收到行 */
  onStatus?: (row: SandboxInstanceRow) => void;
}

function harness(options: HarnessOptions = {}): Harness {
  const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-farm-"));
  const file = path.join(dir, "instances.json");
  if (options.seed !== undefined) {
    const seed = Array.isArray(options.seed) ? options.seed : [options.seed];
    writeFileSync(file, JSON.stringify({ schema: 1, instances: seed }), "utf8");
  }
  const msb = new FakeMsb();
  const providers: FakeProvider[] = [];
  const diag = new FakeDiagnostics();
  let port = 51_000;
  let nameIndex = 0;
  const names = options.names ?? [];
  const farm = new MicrosandboxFarm({
    registryFile: file,
    runner: msb,
    diagnostics: diag,
    memory: () => options.memory ?? { totalBytes: 64 * GB, availableBytes: 32 * GB },
    maxInstances: () => options.maxInstances ?? 2,
    pickPort: async () => {
      if (options.pickPortDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.pickPortDelayMs));
      }
      return (port += 1);
    },
    instanceName: () => names[nameIndex++] ?? `orbita-test-${nameIndex}`,
    log: () => undefined,
    ...(options.onStatus === undefined ? {} : { onStatus: options.onStatus }),
    providerFor: ({ instanceId, ref }) => {
      const provider = new FakeProvider({ instanceId, ref });
      if (options.lane !== undefined) provider.sandbox = options.lane(provider);
      options.configureProvider?.(provider);
      providers.push(provider);
      return provider;
    },
  });
  return { farm, msb, providers, diag, file, dir };
}

function seedRecord(overrides: Partial<SandboxRegistryRecord> = {}): SandboxRegistryRecord {
  return {
    instanceId: "msb-seed",
    sessionId: "session-a",
    msbName: "orbita-seed",
    hostPort: 50_001,
    viewerPort: 50_002,
    state: "running",
    createdAt: "2026-12-12T00:00:00.000Z",
    lastActive: "2026-12-12T00:00:00.000Z",
    templateId: "unknown",
    ...overrides,
  };
}

describe("parseMsbList / parseMsbInspection", () => {
  it("list 取 name + status；空输出 = 空表；坏 JSON 报错而不是当成空", () => {
    assert.deepEqual(parseMsbList("[]"), { ok: true, entries: [] });
    assert.deepEqual(parseMsbList(""), { ok: true, entries: [] });
    const parsed = parseMsbList('[{"name":"a","status":"Running","image":"x"},{"name":"b"}]');
    assert.deepEqual(parsed, { ok: true, entries: [{ name: "a", status: "Running" }, { name: "b", status: "Unknown" }] });
    assert.equal(parseMsbList("not json").ok, false);
    assert.equal(parseMsbList('{"name":"a"}').ok, false);
  });

  it("inspect 在嵌套结构里按 guest_port 找 host_port", () => {
    const reply = parseMsbInspection(
      JSON.stringify({
        status: "Running",
        active_config: { network: { ports: [{ guest_port: 15311, host_port: 61001 }, { guest_port: 6080, host_port: 61002 }] } },
      }),
    );
    assert.equal(reply.ok, true);
    if (reply.ok) assert.deepEqual(reply.inspection, { status: "Running", bridgePort: 61001, viewerPort: 61002 });
  });
});

describe("MicrosandboxFarm 分配", () => {
  it("两个会话 → 两台独立实例：名字、端口、provider 都不同", async () => {
    const h = harness();
    const a = await h.farm.ensure("session-a");
    const b = await h.farm.ensure("session-b");
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    if (!a.ok || !b.ok) return;
    assert.notEqual(a.row.instanceId, b.row.instanceId);
    assert.notEqual(a.row.msbName, b.row.msbName);
    assert.notEqual(a.row.hostPort, b.row.hostPort);
    assert.notEqual(a.row.viewerPort, b.row.viewerPort);
    assert.equal(h.providers.length, 2);
    assert.deepEqual(
      h.providers.map((provider) => provider.ref.name).sort(),
      [a.row.msbName, b.row.msbName].sort(),
    );
    const list = await h.farm.listInstances();
    assert.equal(list.instances.length, 2);
    assert.ok(list.instances.every((row) => row.state === "running"));
  });

  it("同一 sessionId 幂等：不重复克隆、instanceId 不变", async () => {
    const h = harness();
    const first = await h.farm.ensure("session-a");
    const second = await h.farm.ensure("session-a");
    assert.equal(first.ok && second.ok, true);
    if (!first.ok || !second.ok) return;
    assert.equal(first.row.instanceId, second.row.instanceId);
    assert.equal(h.providers.length, 1);
    // 第二次走「已有实例且 running」：不重复 start
    assert.equal(h.providers[0]?.starts, 1);
  });

  it("并发 ensure 同一会话：只创建一个 provider", async () => {
    const h = harness();
    const results = await Promise.all([h.farm.ensure("session-a"), h.farm.ensure("session-a"), h.farm.ensure("session-a")]);
    assert.ok(results.every((result) => result.ok));
    assert.equal(h.providers.length, 1);
    const list = await h.farm.listInstances();
    assert.equal(list.instances.length, 1);
  });

  it("会话键为空 / 过长：session-invalid", async () => {
    const h = harness();
    const empty = await h.farm.ensure("   ");
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.code, "session-invalid");
    const long = await h.farm.ensure("x".repeat(201));
    assert.equal(long.ok, false);
    if (!long.ok) assert.equal(long.code, "session-invalid");
    assert.equal(h.providers.length, 0);
  });
});

describe("MicrosandboxFarm 准入", () => {
  it("台数到顶：第三台被拒（原因码 + 事实），不创建", async () => {
    const h = harness({ maxInstances: 2 });
    assert.equal((await h.farm.ensure("a")).ok, true);
    assert.equal((await h.farm.ensure("b")).ok, true);
    const third = await h.farm.ensure("c");
    assert.equal(third.ok, false);
    if (!third.ok) {
      assert.equal(third.code, "instance-limit");
      assert.equal(third.facts["instances"], "2");
      assert.equal(third.facts["maxInstances"], "2");
    }
    assert.equal(h.providers.length, 2);
  });

  it("拿不到空闲端口：start-failed（不把内部异常抛给 IPC）", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-farm-ports-"));
    const msb = new FakeMsb();
    const farm = new MicrosandboxFarm({
      registryFile: path.join(dir, "instances.json"),
      runner: msb,
      // 诊断日志写到临时目录（单测不往用户 %APPDATA% 里写）
      diagnostics: createMicrosandboxDiagnostics({ file: path.join(dir, "diagnostics.jsonl"), log: () => undefined }),
      memory: () => ({ totalBytes: 64 * GB, availableBytes: 32 * GB }),
      maxInstances: () => 2,
      // 同一个端口永远给回来：第二个 hostfwd 会撞上，10 次后放弃
      pickPort: async () => 51_234,
      instanceName: () => "orbita-ports",
      log: () => undefined,
      providerFor: ({ instanceId, ref }) => new FakeProvider({ instanceId, ref }),
    });
    const result = await farm.ensure("session-a");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "start-failed");
      assert.equal(result.facts["reason"], "no-free-port");
    }
    assert.equal((await farm.listInstances()).instances.length, 0, "端口都拿不到就不该留下记录");
  });

  it("宿主可用内存不足：insufficient-memory（即使台数没到顶）", async () => {
    const h = harness({
      maxInstances: 4,
      memory: { totalBytes: 64 * GB, availableBytes: 16 * GB + SANDBOX_INSTANCE_BYTES - 1 },
    });
    const first = await h.farm.ensure("a");
    assert.equal(first.ok, false);
    if (!first.ok) {
      assert.equal(first.code, "insufficient-memory");
      assert.equal(first.facts["reserveBytes"], String(16 * GB));
    }
    assert.equal(h.providers.length, 0);
  });

  it("新分配的占位启动失败：释放占位，下一台还能建（失败不占住上限）", async () => {
    let failures = 1;
    const h = harness({
      maxInstances: 1,
      configureProvider: (provider) => {
        if (failures > 0) {
          failures -= 1;
          provider.failStart = true;
        }
      },
    });
    const first = await h.farm.ensure("session-a");
    assert.equal(first.ok, false);
    if (!first.ok) assert.equal(first.code, "start-failed");
    assert.deepEqual(await h.farm.registry.list(), [], "新占位启动失败要释放，不能一直占着上限");
    const second = await h.farm.ensure("session-b");
    assert.equal(second.ok, true, second.ok ? "" : JSON.stringify(second));
    assert.equal((await h.farm.registry.list()).length, 1);
  });
});

describe("MicrosandboxFarm 并发准入", () => {
  it("maxInstances=1 并发 ensure 两个不同会话：10/10 只成功一台，另一台 instance-limit", async () => {
    for (let round = 0; round < 10; round += 1) {
      const h = harness({ maxInstances: 1, pickPortDelayMs: 5 });
      const results = await Promise.all([h.farm.ensure("session-a"), h.farm.ensure("session-b")]);
      const ok = results.filter((result) => result.ok);
      const refused = results.filter((result) => !result.ok);
      assert.equal(ok.length, 1, `第 ${round + 1} 轮：只应成功一台（${JSON.stringify(results)}）`);
      assert.equal(refused.length, 1, `第 ${round + 1} 轮：另一台必须被拒`);
      const failure = refused[0];
      assert.ok(failure !== undefined && !failure.ok);
      if (failure !== undefined && !failure.ok) {
        assert.equal(failure.code, "instance-limit", `第 ${round + 1} 轮：${JSON.stringify(failure)}`);
        assert.equal(failure.facts["maxInstances"], "1");
      }
      assert.equal((await h.farm.registry.list()).length, 1, `第 ${round + 1} 轮：Registry 只能有一条记录`);
      assert.equal(h.providers.length, 1, `第 ${round + 1} 轮：只应创建一台 provider`);
      assert.equal((await h.farm.listInstances()).instances.length, 1, `第 ${round + 1} 轮：列表只有一台`);
    }
  });

  it("并发不同会话在 maxInstances=2 时：恰好两台成功，第三台被拒", async () => {
    const h = harness({ maxInstances: 2, pickPortDelayMs: 5 });
    const results = await Promise.all([
      h.farm.ensure("session-a"),
      h.farm.ensure("session-b"),
      h.farm.ensure("session-c"),
    ]);
    assert.equal(results.filter((result) => result.ok).length, 2);
    assert.equal(results.filter((result) => !result.ok && result.code === "instance-limit").length, 1);
    assert.equal((await h.farm.registry.list()).length, 2);
  });
});

describe("MicrosandboxFarm 生命周期", () => {
  it("stop 保留记录与磁盘（不调 remove）", async () => {
    const h = harness();
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const stopped = await h.farm.stopInstance(created.row.instanceId);
    assert.equal(stopped.ok, true);
    if (stopped.ok) assert.equal(stopped.row.state, "stopped");
    assert.equal(h.providers[0]?.stops, 1);
    assert.equal(h.msb.count("remove"), 0);
    const list = await h.farm.listInstances();
    assert.equal(list.instances.length, 1);
    assert.equal(list.instances[0]?.state, "stopped");
  });

  it("reset：销毁旧实例 → 换端口从模板重建（同一 instanceId）", async () => {
    const h = harness();
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const oldPort = created.row.hostPort;
    const reset = await h.farm.resetInstance(created.row.instanceId);
    assert.equal(reset.ok, true, reset.ok ? "" : JSON.stringify(reset));
    if (!reset.ok) return;
    assert.equal(reset.row.instanceId, created.row.instanceId);
    assert.equal(reset.row.sessionId, "session-a");
    assert.equal(reset.row.state, "running");
    assert.notEqual(reset.row.hostPort, oldPort);
    assert.equal(h.providers.length, 2);
    assert.equal(h.providers[0]?.destroys, 1);
    assert.equal(h.msb.count("remove"), 1);
  });

  it("destroy：停 + 删，记录清空，msb 里确实没有了", async () => {
    const h = harness();
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const destroyed = await h.farm.destroyInstance(created.row.instanceId);
    assert.equal(destroyed.ok, true);
    assert.equal(h.providers[0]?.destroys, 1);
    assert.ok(h.msb.calls.some((args) => args[0] === "remove" && args.includes(created.row.msbName)));
    const list = await h.farm.listInstances();
    assert.deepEqual(list.instances, []);
  });

  it("destroy 后 msb 仍列着这台：回 destroy-failed，不假装成功", async () => {
    const h = harness();
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    if (!created.ok) return;
    h.msb.entries.set(created.row.msbName, { status: "Running" });
    h.msb.keepAfterRemove = true;
    const destroyed = await h.farm.destroyInstance(created.row.instanceId);
    assert.equal(destroyed.ok, false);
    if (!destroyed.ok) assert.equal(destroyed.code, "destroy-failed");
    assert.equal((await h.farm.listInstances()).instances.length, 1);
  });

  it("启动失败：记录留 error（不丢），下一次 ensure 复用同一条记录重试", async () => {
    const h = harness();
    const first = await h.farm.ensure("session-a");
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const provider = h.providers[0];
    assert.ok(provider);
    await h.farm.stopInstance(first.row.instanceId);
    // 停掉之后把 start 弄坏，再 ensure：同一条记录、同一个 instanceId
    provider.failStart = true;
    const again = await h.farm.ensure("session-a");
    assert.equal(again.ok, false);
    if (!again.ok) assert.equal(again.code, "start-failed");
    const list = await h.farm.listInstances();
    assert.equal(list.instances.length, 1);
    assert.equal(list.instances[0]?.instanceId, first.row.instanceId);
    assert.equal(list.instances[0]?.state, "error");
    assert.equal((await h.farm.registry.list()).length, 1);
  });
});

describe("MicrosandboxFarm 崩溃恢复与对账", () => {
  it("重启后：Registry 有、msb 在跑 → 标 orphan；ensure 自动接管且不重复创建", async () => {
    const seed = seedRecord({ state: "running" });
    const h = harness({ seed });
    h.msb.entries.set(seed.msbName, { status: "Running" });
    const list = await h.farm.listInstances();
    assert.equal(list.instances.length, 1);
    assert.equal(list.instances[0]?.state, "orphan");

    const ensured = await h.farm.ensure(seed.sessionId);
    assert.equal(ensured.ok, true, ensured.ok ? "" : JSON.stringify(ensured));
    if (!ensured.ok) return;
    assert.equal(ensured.row.instanceId, seed.instanceId);
    assert.equal(h.providers.length, 1);
    assert.deepEqual(h.providers[0]?.adoptCalls, [{ running: true }]);
    assert.equal(h.providers[0]?.starts, 1);
    assert.equal(h.msb.count("create"), 0);
    assert.equal((await h.farm.listInstances()).instances.length, 1);
  });

  it("崩在 creating：msb 里实例已经在 → 复用同一条记录，不再克隆", async () => {
    const seed = seedRecord({ state: "creating" });
    const h = harness({ seed });
    h.msb.entries.set(seed.msbName, { status: "Stopped" });
    const ensured = await h.farm.ensure(seed.sessionId);
    assert.equal(ensured.ok, true);
    if (!ensured.ok) return;
    assert.equal(ensured.row.instanceId, seed.instanceId);
    assert.equal(h.providers.length, 1);
    assert.deepEqual(h.providers[0]?.adoptCalls, [{ running: false }]);
  });

  it("Registry 有、msb 里没了 → ensure 按原 instanceId 重建（记录不增）", async () => {
    const seed = seedRecord({ state: "running" });
    const h = harness({ seed });
    const list = await h.farm.listInstances();
    assert.equal(list.instances[0]?.state, "missing");

    const ensured = await h.farm.ensure(seed.sessionId);
    assert.equal(ensured.ok, true);
    if (!ensured.ok) return;
    assert.equal(ensured.row.instanceId, seed.instanceId);
    assert.equal(h.providers.length, 1);
    const after = await h.farm.listInstances();
    assert.equal(after.instances.length, 1);
    assert.equal(after.instances[0]?.state, "running");
  });

  it("in-flight 的 creating 记录（msb 里还没有）不会被标成 missing", async () => {
    const h = harness();
    await h.farm.init();
    // 本进程写下的占位（运行期对账）：msb 里没有它，但 provider 还没登记完，不能判死。
    await h.farm.registry.upsert(seedRecord({ state: "creating", sessionId: "in-flight" }));
    const list = await h.farm.listInstances();
    assert.equal(list.instances.length, 1);
    assert.equal(list.instances[0]?.state, "creating");
    // 也仍算作占位，准入不会因为「看着像 missing」多放一台进来
    assert.equal(list.admission.facts.instances, 1);
  });

  it("崩溃遗留的幽灵 creating/starting/stopping：首次对账收敛成 missing，不再永远「启动中」", async () => {
    // 现场：应用在「新建实例」的启动窗口内被强杀——Registry 里留着 creating/starting，
    // msb 里没有那台（首期验收 F1：徽标永久「启动中…」、行上按钮全灰、还占着准入名额）。
    const ghosts = [
      seedRecord({ instanceId: "msb-ghost-creating", msbName: "orbita-ghost-c", sessionId: "s1", state: "creating" }),
      seedRecord({ instanceId: "msb-ghost-starting", msbName: "orbita-ghost-s", sessionId: "s2", state: "starting" }),
      seedRecord({ instanceId: "msb-ghost-stopping", msbName: "orbita-ghost-t", sessionId: "s3", state: "stopping" }),
    ];
    const h = harness({ seed: ghosts, maxInstances: 4 });
    // init() = 本进程首次对账
    await h.farm.init();
    const list = await h.farm.listInstances();
    assert.deepEqual(
      list.instances.map((row) => row.state),
      ["missing", "missing", "missing"],
    );
    // 主徽标不再是卡住的「启动中」；占位也不再占名额（三台都 missing）。
    assert.equal(h.farm.status().state, "off");
    assert.equal(list.admission.ok, true);
    assert.equal(list.admission.facts.instances, 0);
    // 一条记录都不删：destory 仍由用户决定（行上「销毁」可用）。
    assert.equal((await h.farm.registry.list()).length, 3);
    assert.equal(h.msb.count("remove"), 0);
  });

  it("首次对账不碰「msb 里确实有一台」的幽灵记录：照样按 Running/Stopped 对账", async () => {
    const seed = seedRecord({ state: "starting", msbName: "orbita-ghost-live", sessionId: "s1" });
    const h = harness({ seed });
    h.msb.entries.set(seed.msbName, { status: "Running" });
    await h.farm.init();
    const list = await h.farm.listInstances();
    assert.equal(list.instances[0]?.state, "orphan");
    assert.equal(h.farm.status().state, "running");
  });

  it("对账把状态改成 running → 推一次聚合状态（不等 5s 轮询）", async () => {
    const seed = seedRecord({ state: "running", msbName: "orbita-push", sessionId: "s1" });
    const pushed: string[] = [];
    const h = harness({ seed, onStatus: (row) => pushed.push(row.msbName) });
    h.msb.entries.set(seed.msbName, { status: "Running" });
    const list = await h.farm.listInstances();
    assert.equal(list.instances[0]?.state, "orphan");
    assert.equal(h.farm.status().state, "running");
    // 推送行只是形状（runtime 收到后自己读 status()）；这里验「推过」且推的是那行
    assert.equal(pushed.length > 0, true);
    assert.equal(pushed[0], seed.msbName);
  });

  it("msb 的 list 失败：什么都不改（不把读不到当成没有）", async () => {
    const seed = seedRecord({ state: "running" });
    const h = harness({ seed });
    h.msb.failList = true;
    const list = await h.farm.listInstances();
    assert.equal(list.instances.length, 1);
    assert.equal(list.instances[0]?.state, "running");
    assert.equal(list.reconciledAt, null);
  });
});

describe("MicrosandboxFarm 孤儿 adopt / delete", () => {
  it("msb 里有、Registry 没有 → orphan 行；destroy 只删那台，不写记录", async () => {
    const h = harness();
    h.msb.entries.set("user-box", { status: "Running" });
    const list = await h.farm.listInstances();
    const orphan = list.instances.find((row) => row.msbName === "user-box");
    assert.ok(orphan);
    assert.equal(orphan?.state, "orphan");
    assert.equal(orphan?.instanceId, "orphan:user-box");
    assert.equal((await h.farm.registry.list()).length, 0);

    const destroyed = await h.farm.destroyInstance("orphan:user-box");
    assert.equal(destroyed.ok, true, destroyed.ok ? "" : JSON.stringify(destroyed));
    assert.ok(h.msb.calls.some((args) => args[0] === "remove" && args.includes("user-box")));
    const after = await h.farm.listInstances();
    assert.equal(after.instances.some((row) => row.msbName === "user-box"), false);
  });

  it("adopt：inspect 拿端口 → 写记录、接管并启动；不再出现在孤儿里", async () => {
    const h = harness();
    h.msb.entries.set("user-box", { status: "Stopped", ports: { bridge: 52_001, viewer: 52_002 } });
    await h.farm.listInstances();
    const adopted = await h.farm.adopt("user-box");
    assert.equal(adopted.ok, true, adopted.ok ? "" : JSON.stringify(adopted));
    if (!adopted.ok) return;
    assert.equal(adopted.row.msbName, "user-box");
    assert.equal(adopted.row.sessionId, "adopted:user-box");
    assert.equal(adopted.row.hostPort, 52_001);
    assert.equal(adopted.row.viewerPort, 52_002);
    assert.equal(adopted.row.state, "running");
    assert.deepEqual(h.providers[0]?.adoptCalls, [{ running: false }]);
    const after = await h.farm.listInstances();
    assert.equal(after.instances.length, 1);
    assert.equal(after.instances[0]?.msbName, "user-box");
    assert.equal((await h.farm.registry.list()).length, 1);
  });

  it("adopt 已管理的受管 orphan：幂等接管（不新建记录、不重复克隆，恢复 running）", async () => {
    const seed = seedRecord({ state: "running" });
    const h = harness({ seed });
    h.msb.entries.set(seed.msbName, { status: "Running" });
    const before = await h.farm.listInstances();
    assert.equal(before.instances[0]?.state, "orphan");

    const adopted = await h.farm.adopt(seed.msbName);
    assert.equal(adopted.ok, true, adopted.ok ? "" : JSON.stringify(adopted));
    if (!adopted.ok) return;
    assert.equal(adopted.row.instanceId, seed.instanceId, "接管不新建记录");
    assert.equal(adopted.row.msbName, seed.msbName);
    assert.equal(adopted.row.state, "running");
    assert.deepEqual(h.providers[0]?.adoptCalls, [{ running: true }]);
    assert.equal(h.providers[0]?.starts, 1);
    assert.equal((await h.farm.registry.list()).length, 1);
    assert.equal((await h.farm.listInstances()).instances.length, 1);

    // 再点一次仍然成功（已 running，不再起第二套）
    const again = await h.farm.adopt(seed.msbName);
    assert.equal(again.ok, true, again.ok ? "" : JSON.stringify(again));
    assert.equal(h.providers.length, 1);
    assert.equal(h.providers[0]?.starts, 1);
  });

  it("adopt 已管理的 name 但 msb 里已经没了：adopt-failed(instance-missing) 并标 missing", async () => {
    const seed = seedRecord({ state: "orphan" });
    const h = harness({ seed });
    const adopted = await h.farm.adopt(seed.msbName);
    assert.equal(adopted.ok, false);
    if (!adopted.ok) {
      assert.equal(adopted.code, "adopt-failed");
      assert.equal(adopted.facts["reason"], "instance-missing");
    }
    assert.equal((await h.farm.registry.list())[0]?.state, "missing");
  });
});

describe("MicrosandboxFarm 按会话路由（PR3-1）", () => {
  it("两个会话各拿自己那台 provider；同一会话再取一次不多建不多起", async () => {
    const h = harness({ lane: (provider) => createFakeLane(provider.instanceId) });
    const a = await h.farm.providerForSession("session-a");
    const b = await h.farm.providerForSession("session-b");
    assert.equal(a.ok, true, a.ok ? "" : JSON.stringify(a));
    assert.equal(b.ok, true, b.ok ? "" : JSON.stringify(b));
    if (!a.ok || !b.ok) return;
    assert.equal(h.providers.length, 2);
    assert.notEqual(a.instanceId, b.instanceId);
    assert.notEqual(a.provider, b.provider, "两个会话不能拿到同一台实例的车道面");
    assert.deepEqual(h.providers.map((p) => p.starts), [1, 1]);

    const again = await h.farm.providerForSession("session-a");
    assert.equal(again.ok, true);
    if (again.ok) {
      assert.equal(again.instanceId, a.instanceId);
      assert.equal(again.provider, a.provider);
    }
    assert.equal(h.providers.length, 2, "同一会话是幂等的：不克隆第二台");
    assert.deepEqual(h.providers.map((p) => p.starts), [1, 1], "在跑就复用，不重复启动");
  });

  it("会话实例被停掉之后：下一次取会把它重新拉起来（ensure 幂等复用同一条记录）", async () => {
    const h = harness({ lane: (provider) => createFakeLane(provider.instanceId) });
    const first = await h.farm.providerForSession("session-a");
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const stopped = await h.farm.stopInstance(first.instanceId);
    assert.equal(stopped.ok, true);
    const second = await h.farm.providerForSession("session-a");
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.instanceId, first.instanceId, "还是同一条记录，不新建实例");
    assert.equal(h.providers.length, 1);
    // 停过就再起一次（同一条记录）：这是「在跑就复用、停了就拉起」，不是又建了一台
    assert.deepEqual(h.providers[0]?.starts, 2);
  });

  it("会话 id 非法（空串）回原因码，不建实例", async () => {
    const h = harness({ lane: (provider) => createFakeLane(provider.instanceId) });
    const result = await h.farm.providerForSession("   ");
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "session-invalid");
    assert.equal(h.providers.length, 0);
  });

  it("桌面租约是每会话一个（PR3：两台微 VM 不该在同一把锁上排队）", () => {
    const h = harness();
    assert.equal(h.farm.capabilities.desktopScope, "per-session");
    assert.equal(h.farm.desktopKey("session-a"), sessionDesktopKey("session-a"));
    assert.notEqual(h.farm.desktopKey("session-a"), h.farm.desktopKey("session-b"));
  });
});

describe("MicrosandboxFarm 主状态 / 主关闭 / Viewer 回退（PR4-1）", () => {
  it("任意一台实例在跑，主状态就是运行中（default 那台缺席也一样）", async () => {
    const h = harness();
    assert.deepEqual(h.farm.status(), { state: "off" });
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    // default 键那台从来没有被创建过：旧实现此时会回 off，设置页徽标说「未启动」
    assert.equal(h.farm.registry.findBySession("default"), null);
    const status = h.farm.status();
    assert.equal(status.state, "running");
    if (status.state === "running") assert.equal(status.backend, "microsandbox");
  });

  it("状态优先级：running > starting > stopping > error", async () => {
    const h = harness();
    const a = await h.farm.ensure("session-a");
    const b = await h.farm.ensure("session-b");
    assert.equal(a.ok && b.ok, true);
    if (!a.ok || !b.ok) return;
    const [first, second] = h.providers;
    assert.ok(first !== undefined && second !== undefined);
    first.state = { state: "error", message: "boom", backend: "microsandbox" };
    second.state = { state: "stopping" };
    assert.equal(h.farm.status().state, "stopping");
    second.state = { state: "starting", startedAt: 1, backend: "microsandbox" };
    assert.equal(h.farm.status().state, "starting");
    second.state = { state: "running", startedAt: 1, bridgeVersion: "x", backend: "microsandbox" };
    assert.equal(h.farm.status().state, "running");
    first.state = { state: "off" };
    second.state = { state: "off" };
    assert.equal(h.farm.status().state, "off");
  });

  it("主 stop() 停掉全部实例，保留记录与磁盘", async () => {
    const h = harness();
    const a = await h.farm.ensure("session-a");
    const b = await h.farm.ensure("session-b");
    assert.equal(a.ok && b.ok, true);
    if (!a.ok || !b.ok) return;
    const stopped = await h.farm.stop();
    assert.equal(stopped.ok, true);
    assert.deepEqual(h.providers.map((provider) => provider.stops), [1, 1]);
    assert.equal(h.msb.count("remove"), 0, "主关闭只停不删：磁盘留给下次启动");
    const list = await h.farm.listInstances();
    assert.deepEqual(list.instances.map((row) => row.state), ["stopped", "stopped"]);
    assert.equal((await h.farm.registry.list()).length, 2);
    assert.equal(h.farm.status().state, "off");
  });

  it("Viewer：default 缺席时回退到第一个 running 实例", async () => {
    const h = harness();
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const viewer = await h.farm.openViewer();
    assert.equal(viewer.ok, true, viewer.ok ? "" : viewer.error);
    if (viewer.ok && "url" in viewer) assert.match(viewer.url, /^http:\/\/127\.0\.0\.1:/);
  });

  it("Viewer：default 有记录但没在跑时回退到另一台在跑的受管实例", async () => {
    const dflt = seedRecord({
      instanceId: "msb-default",
      sessionId: "default",
      msbName: "orbita-default",
      state: "stopped",
    });
    const other = seedRecord({ state: "running" });
    const h = harness({ seed: [dflt, other] });
    h.msb.entries.set(dflt.msbName, { status: "Stopped" });
    h.msb.entries.set(other.msbName, { status: "Running" });

    const viewer = await h.farm.openViewer();
    assert.equal(viewer.ok, true, viewer.ok ? "" : viewer.error);
    assert.equal(h.providers.length, 1);
    assert.equal(h.providers[0]?.ref.name, other.msbName, "回退到在跑的那台，不是 default");
  });

  it("Viewer：一台都没在跑时如实回「没在运行」", async () => {
    const dflt = seedRecord({ sessionId: "default", state: "stopped" });
    const h = harness({ seed: dflt });
    h.msb.entries.set(dflt.msbName, { status: "Stopped" });
    const viewer = await h.farm.openViewer();
    assert.equal(viewer.ok, false);
  });
});

describe("MicrosandboxFarm 崩溃重启（强杀后 VM 仍 Running，PR4-1 第 2 轮）", () => {
  it("主状态：受管记录被对账标 orphan 后仍是 running（runtime.status/runningBackend 跟着它）", async () => {
    const seed = seedRecord({ state: "running" });
    const h = harness({ seed });
    h.msb.entries.set(seed.msbName, { status: "Running" });
    const list = await h.farm.listInstances();
    assert.equal(list.instances[0]?.state, "orphan", "重启后没有内存态，只能靠对账标 orphan");

    const status = h.farm.status();
    assert.equal(status.state, "running", "msb 里在跑的受管实例不能报 off");
    if (status.state === "running") assert.equal(status.backend, "microsandbox");
    assert.equal(h.providers.length, 0, "只读状态不该 attach / 启动任何实例");
  });

  it("Viewer：回退到受管 orphan，先 attach（adopt running）再开，不重建", async () => {
    const seed = seedRecord({ state: "running" });
    const h = harness({ seed });
    h.msb.entries.set(seed.msbName, { status: "Running" });
    await h.farm.listInstances();
    assert.equal(h.farm.registry.findBySession("default"), null);

    const viewer = await h.farm.openViewer();
    assert.equal(viewer.ok, true, viewer.ok ? "" : viewer.error);
    assert.equal(h.providers.length, 1);
    assert.equal(h.providers[0]?.ref.name, seed.msbName);
    assert.deepEqual(h.providers[0]?.adoptCalls, [{ running: true }], "按「在跑」接管，不重跑桌面");
    assert.equal(h.providers[0]?.starts, 1);
    assert.equal(h.msb.count("create"), 0, "崩溃重启的 Viewer 不该新建实例");
    assert.equal((await h.farm.registry.list())[0]?.state, "running");
  });

  it("Viewer：msb 里有、Registry 没有的孤儿不被冒名打开", async () => {
    const h = harness();
    h.msb.entries.set("user-box", { status: "Running" });
    await h.farm.listInstances();
    assert.equal(h.farm.status().state, "running");
    const viewer = await h.farm.openViewer();
    assert.equal(viewer.ok, false, "没接管过的实例不归任何会话，不能替他打开");
    assert.equal(h.providers.length, 0);
  });

  it("主 stop()：崩溃重启、#entries 为空时也能 attach 后停掉受管 orphan，保留记录与磁盘", async () => {
    const seed = seedRecord({ state: "running" });
    const h = harness({ seed });
    h.msb.entries.set(seed.msbName, { status: "Running" });
    await h.farm.listInstances();
    assert.equal(h.farm.status().state, "running");

    const stopped = await h.farm.stop();
    assert.equal(stopped.ok, true, stopped.ok ? "" : stopped.error);
    assert.equal(h.providers.length, 1);
    assert.deepEqual(h.providers[0]?.adoptCalls, [{ running: true }], "先 attach 再 stop");
    assert.equal(h.providers[0]?.stops, 1);
    assert.equal(h.msb.count("remove"), 0, "主关闭只停不删：磁盘留给下次启动");

    const records = await h.farm.registry.list();
    assert.equal(records.length, 1, "记录保留");
    assert.equal(records[0]?.state, "stopped");
    assert.equal(h.farm.status().state, "off");
  });
});

describe("MicrosandboxFarm 生命周期诊断日志（PR4-3）", () => {
  it("create / stop / destroy 都记一条：实例 + 会话 + 耗时 + 结果", async () => {
    const h = harness();
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const stopped = await h.farm.stopInstance(created.row.instanceId);
    assert.equal(stopped.ok, true);
    const destroyed = await h.farm.destroyInstance(created.row.instanceId);
    assert.equal(destroyed.ok, true);

    const actions = h.diag.actions();
    for (const action of ["create", "stop", "destroy"]) assert.ok(actions.includes(action), `缺 ${action} 事件`);
    const create = h.diag.events.find((event) => event.action === "create");
    assert.ok(create !== undefined);
    assert.equal(create.result, "ok");
    assert.equal(create.instanceId, created.row.instanceId);
    assert.equal(create.sessionId, "session-a");
    assert.equal(create.msbName, created.row.msbName);
    assert.equal(typeof create.durationMs, "number");
    assert.match(create.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  });

  it("启动失败记一条 error，别的实例的会话也进日志", async () => {
    const h = harness({ configureProvider: (provider) => (provider.failStart = true) });
    const failed = await h.farm.ensure("session-a");
    assert.equal(failed.ok, false);
    const event = h.diag.events.find((item) => item.action === "error");
    assert.ok(event !== undefined, "启动失败必须有 error 事件");
    assert.equal(event.result, "failed");
    assert.equal(event.code, "start-failed");
    assert.equal(event.sessionId, "session-a");
  });

  it("对账发现孤儿只记一次（不是每次都刷一行）", async () => {
    const h = harness();
    h.msb.entries.set("orbita-loose", { status: "Running" });
    await h.farm.listInstances();
    await h.farm.listInstances();
    const orphans = h.diag.events.filter((event) => event.action === "orphan");
    assert.equal(orphans.length, 1);
    assert.equal(orphans[0]?.msbName, "orbita-loose");
    assert.equal(orphans[0]?.result, "observed");
    // 在跑的孤儿也算主状态（PR4-1：任意运行实例）
    assert.equal(h.farm.status().state, "running");
  });

  it("事件字段是白名单：不带路径 / 提示词 / 文件内容", async () => {
    const h = harness();
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    if (!created.ok) return;
    await h.farm.stopInstance(created.row.instanceId);
    const allowed = new Set([
      "timestamp",
      "action",
      "result",
      "instanceId",
      "sessionId",
      "msbName",
      "durationMs",
      "code",
    ]);
    for (const event of h.diag.events) {
      for (const key of Object.keys(event)) assert.ok(allowed.has(key), `诊断事件混进了 ${key}`);
      const text = JSON.stringify(event);
      assert.doesNotMatch(text, /[A-Za-z]:\\|\/Users\/|secret|apiKey|prompt/i);
    }
  });
});

describe("MicrosandboxFarm 回归：主关闭不动孤儿（PR4-5）", () => {
  it("msb 里有、Registry 没有的实例：主 stop() 不为它下发 stop/remove", async () => {
    const h = harness();
    const created = await h.farm.ensure("session-a");
    assert.equal(created.ok, true);
    h.msb.entries.set("orbita-loose", { status: "Running" });
    await h.farm.listInstances();
    assert.ok((await h.farm.listInstances()).instances.some((row) => row.msbName === "orbita-loose"));

    const stopped = await h.farm.stop();
    assert.equal(stopped.ok, true);
    assert.equal(
      h.msb.calls.some((args) => args[0] === "stop" && args.includes("orbita-loose")),
      false,
      "孤儿还没被 adopt，主关闭不能替用户停它",
    );
    const list = await h.farm.listInstances();
    assert.ok(list.instances.some((row) => row.msbName === "orbita-loose"), "孤儿行还在，等用户决定 adopt/destroy");
    // 受管那台照常停了
    assert.equal(list.instances.find((row) => row.msbName === created.row.msbName)?.state, "stopped");
  });
});

/**
 * 设置页「看一眼」的目标实例（2026-12-15 打包版验收）。
 *
 * 现场：只有 manual 实例在跑（用户从实例列表点「新建实例」建的），default 那台不存在。
 * 原来的 `screenshot()` 只取 default 的 provider → 回「隔离桌面没有在运行」，可桌明明在
 * 眼前。现在与 openViewer 同口径回退到在跑的受管实例，且多台时按 (createdAt, instanceId)
 * 稳定排序——同一状态连点两次要看到同一块桌面。
 */
describe("MicrosandboxFarm 看一眼（screenshot 回退）", () => {
  /** 造 harness 并把每台实例的车道假件收下来（按 msbName 认是哪台收到了动作） */
  function withLanes(): { h: Harness; lanes: Map<string, ReturnType<typeof createFakeLane>> } {
    const lanes = new Map<string, ReturnType<typeof createFakeLane>>();
    const h = harness({
      lane: (provider) => {
        const lane = createFakeLane(provider.ref.name);
        lanes.set(provider.ref.name, lane);
        return lane;
      },
    });
    return { h, lanes };
  }

  it("只有 manual 实例在跑：screenshot 回退到它（不再回「隔离桌面没有在运行」）", async () => {
    const { h, lanes } = withLanes();
    const created = await h.farm.ensure("manual-1");
    assert.equal(created.ok, true, created.ok ? "" : JSON.stringify(created));
    if (!created.ok) return;
    const shot = await h.farm.screenshot(640);
    assert.equal(shot.ok, true, shot.ok ? "" : JSON.stringify(shot));
    assert.deepEqual(lanes.get(created.row.msbName)?.calls, ["screenshot:640"]);
    // 没有 default 那台，说明回退不是靠「顺手建一台 default」
    assert.equal(h.farm.registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY), null);
  });

  it("default 在跑：优先 default（哪怕别的会话那台先建）", async () => {
    const { h, lanes } = withLanes();
    const manual = await h.farm.ensure("manual-1");
    const def = await h.farm.ensure(MICROSANDBOX_DEFAULT_SESSION_KEY);
    assert.equal(manual.ok && def.ok, true);
    if (!manual.ok || !def.ok) return;
    const shot = await h.farm.screenshot();
    assert.equal(shot.ok, true, shot.ok ? "" : JSON.stringify(shot));
    assert.deepEqual(lanes.get(def.row.msbName)?.calls, ["screenshot:"]);
    assert.deepEqual(lanes.get(manual.row.msbName)?.calls, []);
  });

  it("多台 running、没有 default：按 (createdAt, instanceId) 取最小那台，与 attach 顺序无关", async () => {
    // 刻意让「本进程 attach 的顺序」与「createdAt 的顺序」相反：先建的那台 createdAt 更晚。
    // 用 Map 迭代顺序的实现会选中 late，这条就红；按记录排序的实现才稳。
    const late = seedRecord({
      instanceId: "msb-late",
      sessionId: "s-late",
      msbName: "orbita-late",
      createdAt: "2026-12-12T00:00:05.000Z",
      lastActive: "2026-12-12T00:00:05.000Z",
      state: "stopped",
    });
    const early = seedRecord({
      instanceId: "msb-early",
      sessionId: "s-early",
      msbName: "orbita-early",
      createdAt: "2026-12-12T00:00:00.000Z",
      lastActive: "2026-12-12T00:00:00.000Z",
      state: "stopped",
    });
    // seed 数组顺序就是 Registry 顺序（late 在前）
    const lanes = new Map<string, ReturnType<typeof createFakeLane>>();
    const h2 = harness({
      seed: [late, early],
      lane: (provider) => {
        const lane = createFakeLane(provider.ref.name);
        lanes.set(provider.ref.name, lane);
        return lane;
      },
    });
    h2.msb.entries.set("orbita-late", { status: "Stopped" });
    h2.msb.entries.set("orbita-early", { status: "Stopped" });
    // 先 attach late，再 attach early：Map 顺序 = [late, early]，与 createdAt 相反
    assert.equal((await h2.farm.ensure("s-late")).ok, true);
    assert.equal((await h2.farm.ensure("s-early")).ok, true);

    const first = await h2.farm.screenshot();
    const second = await h2.farm.screenshot();
    assert.equal(first.ok && second.ok, true);
    // early（createdAt 更早）收到两次；late 一次也没有
    assert.deepEqual(lanes.get("orbita-early")?.calls, ["screenshot:", "screenshot:"]);
    assert.deepEqual(lanes.get("orbita-late")?.calls, []);
  });

  it("一台都不在跑（default 有记录但已停、别的实例也停）：仍回原错误", async () => {
    const { h, lanes } = withLanes();
    const created = await h.farm.ensure("manual-1");
    assert.equal(created.ok, true);
    if (!created.ok) return;
    await h.farm.stopInstance(created.row.instanceId);
    const shot = await h.farm.screenshot();
    assert.equal(shot.ok, false);
    if (shot.ok) return;
    // 原错误就是「隔离桌面没有在运行」那句（三个后端同源）
    assert.match(shot.error, /没有在运行/);
    // 没把已停的那台拿来拍（否则它会自己回一句“没在运行”，看起来像真的执行过）
    assert.deepEqual(lanes.get(created.row.msbName)?.calls, []);
  });

  it("default 已停、另一台在跑：回退到在跑那台（不停用 default 的空壳）", async () => {
    const { h, lanes } = withLanes();
    const def = await h.farm.ensure(MICROSANDBOX_DEFAULT_SESSION_KEY);
    const manual = await h.farm.ensure("manual-1");
    assert.equal(def.ok && manual.ok, true);
    if (!def.ok || !manual.ok) return;
    await h.farm.stopInstance(def.row.instanceId);
    const shot = await h.farm.screenshot(320);
    assert.equal(shot.ok, true, shot.ok ? "" : JSON.stringify(shot));
    assert.deepEqual(lanes.get(manual.row.msbName)?.calls, ["screenshot:320"]);
    assert.deepEqual(lanes.get(def.row.msbName)?.calls, []);
  });
});
