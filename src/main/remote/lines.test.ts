import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LineCheckDone, LineProgressBody, LineSwitchedEvent } from "../../shared/remote-line.ts";
import type { CloudLineReport, CloudRoute, CloudUnreachable } from "../../shared/remote-setup.ts";
import { fixtureHostKeyLine, fixtureStrangerKeyLine } from "./fixture.ts";
import { sshConfigPath, type OfferedHostKey } from "./host-key.ts";
import type { LineTestResult, MeasureTarget } from "./line-check.ts";
import { hostKeyFingerprint, LinePins } from "./line-pins.ts";
import { LineCheckService } from "./line-service.ts";
import { LineStore } from "./line-store.ts";
import { LinesService, type LineEditOutcome, type LinesComputer, type LinesDeps } from "./lines.ts";
import { INTERCONNECT_OFF_DETAIL } from "./interconnect-switch.ts";
import { readSource } from "../../shared/source-text.test-util.ts";

const ID = "c1";
const RELAY: CloudRoute = { kind: "relay", address: "dev@relay.example.net:2223", relay: { host: "relay.example.net", port: 2223, account: "tunnel" } };
const DIRECT: CloudRoute = { kind: "direct", address: "dev@labbox" };
const TS: CloudRoute = { kind: "tailscale", address: "dev@labbox.example.ts.net" };
/** 本机加这台时用的是邀请里的第一条 */
const HOME = RELAY.address;
const KEY = fixtureHostKeyLine("labbox");
const STRANGER = fixtureStrangerKeyLine("dev@labbox");
const REINSTALLED = fixtureHostKeyLine("labbox-reinstalled");

function measured(target: MeasureTarget, medianMs: number): LineCheckDone {
  return {
    ssh: target.ssh,
    kind: target.kind,
    measuredAt: 1,
    outcome: "measured",
    readyMs: 100,
    sent: 10,
    failed: 0,
    timesMs: Array.from({ length: 10 }, () => medianMs),
    medianMs,
    slowestMs: medianMs,
    end: "complete",
    tailscale: null,
    verdict: { band: "good", severe: false, cause: null, suggestions: [] },
  };
}

function unreachable(target: MeasureTarget, reason: CloudUnreachable): LineCheckDone {
  return { ssh: target.ssh, kind: target.kind, measuredAt: 1, outcome: "unreachable", reason, detail: `fake ${reason}` };
}

interface World {
  dir: string;
  lines: LinesService;
  checks: LineCheckService;
  store: LineStore;
  pins: LinePins;
  computers: LinesComputer[];
  /** 每个地址量出来的中位数；没写的是连不上（timeout） */
  medians: Map<string, number>;
  measureOutcome: Map<string, CloudUnreachable>;
  /** 量这些地址时人按了停 */
  stoppedAt: Set<string>;
  measured: MeasureTarget[];
  /** 每个地址连一次的结果；没写的连得上 */
  tests: Map<string, LineTestResult>;
  tested: MeasureTarget[];
  testDelayMs: number;
  inFlight: { now: number; max: number };
  hostKeys: string[];
  homeMatches: boolean;
  /** 本机 known_hosts 为家地址记着的指纹 */
  recorded: string[];
  hostKeyReads: number;
  homeAsked: { home: string; fingerprints: readonly string[] }[];
  offered: Map<string, OfferedHostKey>;
  offeredAsked: string[];
  edits: string[];
  events: LineSwitchedEvent[];
  clock: { now: number };
  pinFilesDuringMeasure: string[][];
  reports: { computerId: string; inUse: string; line: CloudLineReport }[];
  reportThrows: boolean;
  /** 互联开着 */
  on: boolean;
  /** 连一次 / 读公钥回来之前跑一下：拿来在这一刻关掉互联 */
  beforeAnswer: (() => void) | null;
  /** 写完一份公钥文件、读完一次电脑列表之后跑一下：拿来在这两种「等」完的那一刻关掉互联 */
  afterPinWrite: (() => void) | null;
  afterComputers: (() => void) | null;
  /** 量邀请里别的线路时装过几次临时公钥 */
  temporaries: number;
}

let world: World | null = null;
const dirs: string[] = [];

async function makeWorld(options: { storePath?: string; dir?: string; computers?: LinesComputer[]; afterPinWrite?: (world: { on: boolean }) => void } = {}): Promise<World> {
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "orbita-lines-")));
  if (options.dir === undefined) dirs.push(dir);
  const partial = {
    dir,
    computers: options.computers ?? [{ id: ID, home: HOME, lines: [RELAY, DIRECT, TS], helper: "lines" as const }],
    medians: new Map<string, number>(),
    measureOutcome: new Map<string, CloudUnreachable>(),
    stoppedAt: new Set<string>(),
    measured: [] as MeasureTarget[],
    tests: new Map<string, LineTestResult>(),
    tested: [] as MeasureTarget[],
    testDelayMs: 0,
    inFlight: { now: 0, max: 0 },
    hostKeys: [KEY],
    homeMatches: true,
    recorded: [hostKeyFingerprint(KEY)],
    hostKeyReads: 0,
    homeAsked: [] as { home: string; fingerprints: readonly string[] }[],
    offered: new Map<string, OfferedHostKey>(),
    offeredAsked: [] as string[],
    edits: [] as string[],
    events: [] as LineSwitchedEvent[],
    clock: { now: 1_000_000 },
    pinFilesDuringMeasure: [] as string[][],
    reports: [] as { computerId: string; inUse: string; line: CloudLineReport }[],
    reportThrows: false,
    on: true,
    beforeAnswer: null as (() => void) | null,
    afterPinWrite: null as (() => void) | null,
    afterComputers: null as (() => void) | null,
    temporaries: 0,
  };
  const startPinWrite = options.afterPinWrite;
  if (startPinWrite !== undefined) partial.afterPinWrite = () => startPinWrite(partial);
  class WatchedPins extends LinePins {
    override async write(computerId: string, keys: readonly string[]): Promise<void> {
      await super.write(computerId, keys);
      partial.afterPinWrite?.();
    }
    override withTemporary<T>(alias: string, key: string, run: (options: string[]) => Promise<T>): Promise<T> {
      partial.temporaries += 1;
      return super.withTemporary(alias, key, run);
    }
  }
  const pins = new WatchedPins({ dir: join(dir, "remote-lines") });
  const store = new LineStore({ path: options.storePath ?? join(dir, "remote-lines.json") });
  const checks = new LineCheckService({
    computer: async (id) => {
      const found = partial.computers.find((computer) => computer.id === id);
      return found === undefined ? null : { ssh: found.home, route: found.lines?.[0] ?? null, lines: found.lines ?? [], pinned: () => pins.options(id) };
    },
    measure: async (target, _signal, onEcho) => {
      partial.measured.push(target);
      partial.pinFilesDuringMeasure.push(await readdir(join(dir, "remote-lines")).catch((): string[] => []));
      if (partial.stoppedAt.has(target.ssh)) return { ssh: target.ssh, kind: target.kind, measuredAt: 1, outcome: "cancelled" };
      const reason = partial.measureOutcome.get(target.ssh);
      if (reason !== undefined) return unreachable(target, reason);
      const median = partial.medians.get(target.ssh);
      if (median === undefined) return unreachable(target, "timeout");
      for (let n = 1; n <= 10; n += 1) onEcho({ n, ms: median });
      return measured(target, median);
    },
  });
  const deps: LinesDeps = {
    computers: async () => {
      const list = partial.computers;
      await Promise.resolve();
      partial.afterComputers?.();
      return list;
    },
    checks,
    test: async (target) => {
      partial.tested.push(target);
      partial.inFlight.now += 1;
      partial.inFlight.max = Math.max(partial.inFlight.max, partial.inFlight.now);
      await new Promise((resolve) => setTimeout(resolve, partial.testDelayMs));
      partial.inFlight.now -= 1;
      partial.beforeAnswer?.();
      return partial.tests.get(target.ssh) ?? { ok: true };
    },
    hostKeys: () => {
      partial.hostKeyReads += 1;
      partial.beforeAnswer?.();
      return Promise.resolve(partial.hostKeys);
    },
    homeMatches: (home, fingerprints) => {
      partial.homeAsked.push({ home, fingerprints });
      return Promise.resolve(partial.homeMatches && partial.recorded.length > 0 && partial.recorded.every((fingerprint) => fingerprints.includes(fingerprint)));
    },
    offered: (target) => {
      partial.offeredAsked.push(target);
      return Promise.resolve(partial.offered.get(target) ?? { ok: false, reason: "timeout", detail: "fake" });
    },
    add: (id): Promise<LineEditOutcome> => {
      partial.edits.push(`add ${id}`);
      return Promise.resolve({ ok: false, failure: "unsupported", detail: "fake" });
    },
    remove: (id): Promise<LineEditOutcome> => {
      partial.edits.push(`remove ${id}`);
      return Promise.resolve({ ok: false, failure: "unsupported", detail: "fake" });
    },
    refresh: (id) => {
      partial.edits.push(`refresh ${id}`);
      return Promise.resolve();
    },
    store,
    pins,
    onSwitched: (event) => partial.events.push(event),
    onLineInUse: (computerId, inUse, line) => {
      if (partial.reportThrows) throw new Error("report broke");
      partial.reports.push({ computerId, inUse, line });
    },
    now: () => partial.clock.now,
    live: () => partial.on,
  };
  const lines = new LinesService(deps);
  await lines.init();
  return Object.assign(partial, { lines, checks, store, pins });
}

beforeEach(async () => {
  world = await makeWorld();
});

afterEach(async () => {
  world = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function w(): World {
  assert.ok(world !== null);
  return world;
}

/** 别的线路连接时带的选项：严格核、只认这台记下的公钥文件、ssh 自己不往里加 */
function assertPinned(options: readonly string[] | undefined, dir: string): void {
  assert.ok(options !== undefined);
  const values = options.filter((_value, index) => options[index - 1] === "-o");
  assert.ok(values.includes("StrictHostKeyChecking=yes"), values.join(" "));
  assert.ok(values.includes(`HostKeyAlias=orbita-line-${ID}`), values.join(" "));
  assert.ok(values.includes(`UserKnownHostsFile=${sshConfigPath(join(dir, "remote-lines", `${ID}.known_hosts`)) ?? ""}`), values.join(" "));
  assert.ok(values.includes("UpdateHostKeys=no"), values.join(" "));
  for (const value of values) assert.doesNotMatch(value, /StrictHostKeyChecking=(no|accept-new|off|ask)/i);
}

describe("本机选线路（只记在本机）", () => {
  test("还没选：路由就是家地址、没有额外选项", () => {
    assert.deepEqual(w().lines.route(HOME), { target: HOME, options: [] });
  });

  test("选另一条：先连一次（带核这台主机公钥的选项），连上了才换；之后连家地址的都改走这一条", async () => {
    const result = await w().lines.choose(ID, TS.address);
    assert.equal(result.ok, true, JSON.stringify(result));
    const tested = w().tested.at(-1);
    assert.equal(tested?.ssh, TS.address);
    assertPinned(tested?.options, w().dir);
    const route = w().lines.route(HOME);
    assert.equal(route.target, TS.address);
    assertPinned(route.options, w().dir);
    assert.equal(w().lines.route("dev@relay.example.net:2223").target, TS.address);
    assert.deepEqual(w().store.get(ID)?.lastSwitch, { from: HOME, to: TS.address, at: w().clock.now, by: "person", cause: null });
    assert.deepEqual(w().events, []);
  });

  test("选的那条连不上：不换，说为什么；出示了别的主机密钥的记成被拒", async () => {
    w().tests.set(TS.address, { ok: false, reason: "timeout", detail: "timed out" });
    assert.deepEqual(await w().lines.choose(ID, TS.address), { ok: false, failure: "unreachable", reason: "timeout", detail: "timed out" });
    assert.deepEqual(w().lines.route(HOME), { target: HOME, options: [] });
    w().tests.set(DIRECT.address, { ok: false, reason: "host-key-changed", detail: "REMOTE HOST IDENTIFICATION HAS CHANGED" });
    const refused = await w().lines.choose(ID, DIRECT.address);
    assert.equal(refused.ok, false);
    assert.equal(w().store.get(ID)?.inUse, null);
    const view = await w().lines.list(ID);
    assert.equal(view?.lines.find((line) => line.line.address === DIRECT.address)?.refused?.detail, "REMOTE HOST IDENTIFICATION HAS CHANGED");
    assert.equal(view?.inUse, HOME);
  });

  test("换回上一条：一步；没换过时说没有上一条", async () => {
    assert.deepEqual(await w().lines.back(ID), { ok: false, failure: "no-previous", detail: "this computer has not switched lines" });
    await w().lines.choose(ID, TS.address);
    const back = await w().lines.back(ID);
    assert.equal(back.ok, true);
    assert.deepEqual(w().lines.route(HOME), { target: HOME, options: [] });
    assert.equal(w().store.get(ID)?.previous, TS.address);
    assert.equal(w().store.get(ID)?.by, "back");
  });

  test("选的只记在本机：选、换回都不碰互联电脑（不加不删、不探测）；重启后照旧走选的那条", async () => {
    await w().lines.choose(ID, DIRECT.address);
    assert.deepEqual(w().edits, []);
    const stored = JSON.parse(await readFile(join(w().dir, "remote-lines.json"), "utf8")) as { v: number; computers: Record<string, Record<string, unknown>> };
    assert.equal(stored.v, 1);
    assert.equal(stored.computers[ID]?.["inUse"], DIRECT.address);
    const again = await makeWorld({ dir: w().dir, storePath: join(w().dir, "remote-lines.json") });
    assert.equal(again.lines.route(HOME).target, DIRECT.address);
    assertPinned(again.lines.route(HOME).options, w().dir);
    assert.equal((await again.lines.list(ID))?.inUse, DIRECT.address);
  });

  test("人改了这台的地址（remote.json 的 ssh 变了）：记着的选择作废，走新地址", async () => {
    await w().lines.choose(ID, DIRECT.address);
    const computer = w().computers[0];
    assert.ok(computer !== undefined);
    computer.home = "dev@192.0.2.50";
    await w().lines.refreshRoutes();
    assert.deepEqual(w().lines.route(HOME), { target: HOME, options: [] });
    assert.deepEqual(w().lines.route("dev@192.0.2.50"), { target: "dev@192.0.2.50", options: [] });
  });

  test("移除这台：本机记的选择与主机公钥文件一起删", async () => {
    await w().lines.choose(ID, DIRECT.address);
    assert.notEqual(await w().pins.read(ID), "");
    await w().lines.drop(ID);
    assert.equal(w().store.get(ID), null);
    assert.equal(await w().pins.read(ID), "");
    assert.deepEqual(w().lines.route(HOME), { target: HOME, options: [] });
  });
});

describe("主机公钥：只认这台已经记下的，从不自动接受", () => {
  test("记下的公钥只来自家地址那条连接、而且本机 known_hosts 为家地址记的都在里面；文件里是这台的别名，不是哪个地址", async () => {
    await w().lines.choose(ID, TS.address);
    assert.deepEqual(w().homeAsked, [{ home: HOME, fingerprints: [hostKeyFingerprint(KEY)] }]);
    assert.equal(await w().pins.read(ID), `orbita-line-${ID} ${KEY}\n`);
    assert.deepEqual(w().store.get(ID)?.hostKeys, [KEY]);
    const view = await w().lines.list(ID);
    assert.deepEqual(
      view?.lines.map((line) => [line.line.address, line.hostKey]),
      [
        [HOME, "own"],
        [DIRECT.address, "pinned"],
        [TS.address, "pinned"],
      ],
    );
  });

  test("对不上本机 known_hosts（读回来的不是家地址记着的那一把）：一把都不记；那条照样带严格的选项去连，连不上就不换", async () => {
    w().homeMatches = false;
    w().tests.set(TS.address, { ok: false, reason: "host-key", detail: "Host key verification failed." });
    const result = await w().lines.choose(ID, TS.address);
    assert.equal(result.ok, false);
    assert.equal(await w().pins.read(ID), "");
    assert.deepEqual(w().store.get(ID)?.hostKeys ?? [], []);
    assertPinned(w().tested.at(-1)?.options, w().dir);
    assert.deepEqual(w().lines.route(HOME), { target: HOME, options: [] });
    assert.equal((await w().lines.list(ID))?.lines.find((line) => line.line.address === TS.address)?.hostKey, "unpinned");
  });

  test("互联电脑报回来的不是公钥（坏的、带私钥的）：不记", async () => {
    w().hostKeys = ["not a key", "-----BEGIN OPENSSH PRIVATE KEY-----"];
    await w().lines.choose(ID, TS.address);
    assert.equal(await w().pins.read(ID), "");
    assert.deepEqual(w().homeAsked, []);
  });

  test("主机密钥真的换了（重装）、人已在家地址上重新确认：经家地址重读，别的线路记的公钥跟着换，旧的被拒记录清掉", async () => {
    await w().lines.choose(ID, TS.address);
    await w().lines.observe(unreachable({ ssh: DIRECT.address, host: "labbox", kind: "direct" }, "host-key-changed"));
    w().hostKeys = [REINSTALLED];
    w().recorded = [hostKeyFingerprint(REINSTALLED)];
    assert.equal(await w().lines.failover(ID, { reason: "host-key-changed", detail: "REMOTE HOST IDENTIFICATION HAS CHANGED" }), null);
    assert.equal(await w().pins.read(ID), `orbita-line-${ID} ${REINSTALLED}\n`);
    assert.deepEqual(w().store.get(ID)?.hostKeys, [REINSTALLED]);
    assert.deepEqual(w().store.get(ID)?.refused, []);
    assert.equal(w().lines.route(HOME).target, TS.address);
  });

  test("重新确认后选别的线路：选之前先换好记的公钥", async () => {
    await w().lines.choose(ID, TS.address);
    w().hostKeys = [REINSTALLED];
    w().recorded = [hostKeyFingerprint(REINSTALLED)];
    await w().lines.choose(ID, DIRECT.address);
    assert.deepEqual(w().store.get(ID)?.hostKeys, [REINSTALLED]);
  });

  test("反过来不行：别的线路上出示了另一把钥、互联电脑也报另一把，只要本机 known_hosts 为家地址记的还是原来那把，什么都不改、不重读", async () => {
    await w().lines.choose(ID, TS.address);
    assert.equal(w().hostKeyReads, 1);
    w().hostKeys = [STRANGER];
    await w().lines.observe(unreachable({ ssh: DIRECT.address, host: "labbox", kind: "direct" }, "host-key-changed"));
    await w().lines.failover(ID, { reason: "host-key-changed", detail: "x" });
    await w().lines.choose(ID, DIRECT.address);
    w().lines.onProbed(ID, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(w().hostKeyReads, 1);
    assert.equal(await w().pins.read(ID), `orbita-line-${ID} ${KEY}\n`);
    assert.deepEqual(w().store.get(ID)?.hostKeys, [KEY]);
  });

  test("known_hosts 变了，但经家地址读回来的对不上新记的那把：留着原来的，不换成读回来的", async () => {
    await w().lines.choose(ID, TS.address);
    w().hostKeys = [STRANGER];
    w().recorded = [hostKeyFingerprint(REINSTALLED)];
    await w().lines.failover(ID, { reason: "host-key-changed", detail: "x" });
    assert.equal(w().hostKeyReads, 2);
    assert.deepEqual(w().store.get(ID)?.hostKeys, [KEY]);
    assert.equal(await w().pins.read(ID), `orbita-line-${ID} ${KEY}\n`);
  });

  test("量线路时出示了别的主机密钥（谁量的都算）：记成被拒，换线时排最后", async () => {
    await w().lines.observe(unreachable({ ssh: DIRECT.address, host: "labbox", kind: "direct" }, "host-key-changed"));
    const view = await w().lines.list(ID);
    assert.notEqual(view?.lines.find((line) => line.line.address === DIRECT.address)?.refused, null);
    await w().lines.observe(unreachable({ ssh: HOME, host: "relay.example.net", kind: "relay" }, "host-key-changed"));
    assert.equal((await w().lines.list(ID))?.lines.find((line) => line.line.address === HOME)?.refused, null);
  });

  test("写出来的 ssh 选项（新代码里的每一处）都不放松主机密钥检查", async () => {
    const files = ["lines.ts", "line-pins.ts", "line-check.ts", "ssh-exec.ts", "line-fixture.ts", "line-store.ts", "line-service.ts"];
    for (const file of files) {
      const text = readSource(join(import.meta.dirname, file));
      assert.doesNotMatch(text, /StrictHostKeyChecking\s*=\s*(no|off|ask|accept-new)|[="'`]accept-new|UpdateHostKeys\s*=\s*(yes|ask)/i, file);
    }
  });
});

describe("正在用的连不上：自动换到别的能用的", () => {
  test("同时试别的每一条，按上次量的从好到坏挑第一条连上的（不是名单顺序）；记下从哪到哪、什么时候、为什么，能一步换回", async () => {
    w().medians.set(DIRECT.address, 80);
    w().medians.set(TS.address, 20);
    await w().checks.compare({ computerId: ID });
    w().testDelayMs = 30;
    const change = await w().lines.failover(ID, { reason: "timeout", detail: "ssh: connect to host relay.example.net port 2223: Operation timed out" });
    assert.deepEqual(change, { from: HOME, to: TS.address, at: w().clock.now, by: "failover", cause: { reason: "timeout", detail: "ssh: connect to host relay.example.net port 2223: Operation timed out" } });
    assert.equal(w().inFlight.max, 2);
    assert.deepEqual(w().tested.map((target) => target.ssh).sort(), [DIRECT.address, TS.address].sort());
    for (const target of w().tested) assertPinned(target.options, w().dir);
    assert.equal(w().lines.route(HOME).target, TS.address);
    assert.equal(w().events.length, 1);
    assert.equal(w().events[0]?.switch.by, "failover");
    assert.equal(w().events[0]?.view.previous, HOME);
    assert.equal((await w().lines.back(ID)).ok, true);
    assert.equal(w().lines.route(HOME).target, HOME);
  });

  test("最好的那条连不上时用下一条；上次被拒的排最后", async () => {
    w().medians.set(DIRECT.address, 80);
    w().medians.set(TS.address, 20);
    await w().checks.compare({ computerId: ID });
    w().tests.set(TS.address, { ok: false, reason: "timeout", detail: "timed out" });
    assert.equal((await w().lines.failover(ID, { reason: "refused", detail: "Connection refused" }))?.to, DIRECT.address);
  });

  test("上次出示了别的主机密钥的那条，量得再快也排最后", async () => {
    w().medians.set(DIRECT.address, 10);
    w().medians.set(TS.address, 50);
    await w().checks.compare({ computerId: ID });
    await w().lines.observe(unreachable({ ssh: DIRECT.address, host: "labbox", kind: "direct" }, "host-key-changed"));
    assert.equal((await w().lines.failover(ID, { reason: "timeout", detail: "timed out" }))?.to, TS.address);
  });

  test("都连不上：什么都不改、不发通知，跟今天一样算连不上", async () => {
    w().tests.set(DIRECT.address, { ok: false, reason: "timeout", detail: "timed out" });
    w().tests.set(TS.address, { ok: false, reason: "host-key-changed", detail: "changed" });
    assert.equal(await w().lines.failover(ID, { reason: "timeout", detail: "timed out" }), null);
    assert.deepEqual(w().lines.route(HOME), { target: HOME, options: [] });
    assert.deepEqual(w().events, []);
    assert.equal(w().store.get(ID)?.inUse ?? null, null);
    assert.notEqual(w().store.get(ID)?.refused.find((each) => each.address === TS.address), undefined);
  });

  test("有上限：正在试时再来一次拿的是同一次；试过之后一分钟内不再试；一分钟后才再试", async () => {
    w().tests.set(DIRECT.address, { ok: false, reason: "timeout", detail: "timed out" });
    w().tests.set(TS.address, { ok: false, reason: "timeout", detail: "timed out" });
    w().testDelayMs = 20;
    const first = w().lines.failover(ID, { reason: "timeout", detail: "x" });
    const second = w().lines.failover(ID, { reason: "timeout", detail: "x" });
    assert.equal(first, second);
    await first;
    assert.equal(w().tested.length, 2);
    w().clock.now += 59_000;
    assert.equal(await w().lines.failover(ID, { reason: "timeout", detail: "x" }), null);
    assert.equal(w().tested.length, 2);
    w().clock.now += 2_000;
    await w().lines.failover(ID, { reason: "timeout", detail: "x" });
    assert.equal(w().tested.length, 4);
  });

  test("不是连不上（认证、主机密钥的问题）：不换，什么都不试", async () => {
    for (const reason of ["no-key", "host-key", "host-key-changed"] as const) {
      assert.equal(await w().lines.failover(ID, { reason, detail: "x" }), null);
    }
    assert.deepEqual(w().tested, []);
  });

  test("只有一条线路的电脑：没有别的可试", async () => {
    const lone = await makeWorld({ computers: [{ id: ID, home: HOME, lines: [RELAY], helper: "route-only" }] });
    assert.equal(await lone.lines.failover(ID, { reason: "timeout", detail: "x" }), null);
    assert.deepEqual(lone.tested, []);
  });
});

describe("连 / 读回来之前关了互联：这一轮线路、公钥、被拒都不记，开回来照常", () => {
  const offNow = (): void => {
    w().beforeAnswer = () => {
      w().beforeAnswer = null;
      w().on = false;
    };
  };
  const fileOf = (): Promise<string> => readFile(join(w().dir, "remote-lines.json"), "utf8").catch(() => "");

  test("一开始就关着：自动换线、人选线路、读公钥、记被拒都不写；开回来照常", async () => {
    w().on = false;
    const before = await fileOf();
    assert.equal(await w().lines.failover(ID, { reason: "timeout", detail: "timed out" }), null);
    assert.equal((await w().lines.choose(ID, TS.address)).ok, false);
    w().lines.onProbed(ID, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await w().lines.observe(unreachable({ ssh: DIRECT.address, host: "labbox", kind: "direct" }, "host-key-changed"));
    assert.equal(await fileOf(), before);
    assert.equal(await w().pins.read(ID), "");
    assert.equal(w().events.length, 0);
    assert.equal(w().lines.route(HOME).target, HOME);
    w().on = true;
    assert.equal((await w().lines.choose(ID, TS.address)).ok, true);
    assert.equal(w().lines.route(HOME).target, TS.address);
    assert.equal(await w().pins.read(ID), `orbita-line-${ID} ${KEY}\n`);
  });

  test("自动换线：别的那条连上了、回来前关了——不换、不记、不推；开回来再换照常", async () => {
    await w().lines.choose(ID, HOME);
    const before = await fileOf();
    offNow();
    assert.equal(await w().lines.failover(ID, { reason: "timeout", detail: "timed out" }), null);
    assert.equal(await fileOf(), before);
    assert.equal(w().lines.route(HOME).target, HOME);
    assert.equal(w().events.length, 0);
    w().on = true;
    w().clock.now += 120_000;
    assert.notEqual(await w().lines.failover(ID, { reason: "timeout", detail: "timed out" }), null);
    assert.notEqual(w().lines.route(HOME).target, HOME);
  });

  test("人选线路：连上了、回来前关了——不换、回互联关了；开回来照常换", async () => {
    w().beforeAnswer = () => {
      if (w().tested.length === 0) return;
      w().beforeAnswer = null;
      w().on = false;
    };
    const refused = await w().lines.choose(ID, TS.address);
    assert.equal(refused.ok, false);
    assert.equal(w().store.get(ID)?.inUse ?? null, null, "没换");
    assert.equal(w().lines.route(HOME).target, HOME);
    w().on = true;
    assert.equal((await w().lines.choose(ID, TS.address)).ok, true);
    assert.equal(w().lines.route(HOME).target, TS.address);
  });

  test("读公钥：家地址读回来之前关了——公钥文件与记录都不写；开回来照常记", async () => {
    offNow();
    w().lines.onProbed(ID, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await w().pins.read(ID), "");
    assert.deepEqual(w().store.get(ID)?.hostKeys ?? [], []);
    w().on = true;
    w().lines.onProbed(ID, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await w().pins.read(ID), `orbita-line-${ID} ${KEY}\n`);
  });

  test("连的时候那条出示了别的主机密钥、回来前关了：不记成被拒", async () => {
    await w().lines.choose(ID, HOME);
    w().tests.set(DIRECT.address, { ok: false, reason: "host-key-changed", detail: "REMOTE HOST IDENTIFICATION HAS CHANGED" });
    offNow();
    await w().lines.choose(ID, DIRECT.address);
    assert.equal((await w().lines.list(ID))?.lines.find((line) => line.line.address === DIRECT.address)?.refused, null);
    w().on = true;
    await w().lines.choose(ID, DIRECT.address);
    assert.notEqual((await w().lines.list(ID))?.lines.find((line) => line.line.address === DIRECT.address)?.refused, null);
  });
});

describe("写线路记录、公钥文件、发换线通知都在动手的那一刻问开关（B-2）", () => {
  const fileOf = (): Promise<string> => readFile(join(w().dir, "remote-lines.json"), "utf8").catch(() => "");

  test("人选的就是正在用的那条、只换记的是谁选的：关着不写，回互联关了；开回来照写", async () => {
    assert.equal((await w().lines.choose(ID, TS.address)).ok, true);
    const before = await fileOf();
    w().on = false;
    const refused = await w().lines.choose(ID, TS.address, "best");
    assert.deepEqual(refused, { ok: false, failure: "unreachable", reason: "unknown", detail: INTERCONNECT_OFF_DETAIL });
    assert.equal(await fileOf(), before);
    w().on = true;
    assert.equal((await w().lines.choose(ID, TS.address, "best")).ok, true);
    assert.equal(w().store.get(ID)?.by, "best");
  });

  test("启动时按记录重写公钥文件：写完第一份那一刻关了，第二份不写；开回来再 init 两份都在", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-lines-"));
    dirs.push(dir);
    const two: LinesComputer[] = [
      { id: "c1", home: HOME, lines: [RELAY, DIRECT], helper: "lines" },
      { id: "c2", home: "dev@gpubox", lines: [{ kind: "direct", address: "dev@gpubox" }, TS], helper: "lines" },
    ];
    const seeded = new LineStore({ path: join(dir, "remote-lines.json") });
    await seeded.update("c1", HOME, (state) => ({ ...state, hostKeys: [KEY] }));
    await seeded.update("c2", "dev@gpubox", (state) => ({ ...state, hostKeys: [KEY] }));
    const started = await makeWorld({ dir, computers: two, afterPinWrite: (state) => (state.on = false) });
    assert.deepEqual((await readdir(join(dir, "remote-lines"))).sort(), ["c1.known_hosts"]);
    started.on = true;
    started.afterPinWrite = null;
    await started.lines.init();
    assert.deepEqual((await readdir(join(dir, "remote-lines"))).sort(), ["c1.known_hosts", "c2.known_hosts"]);
  });

  test("记公钥：公钥文件写完、记录还没写的那一刻关了——记录不写；开回来照常记", async () => {
    w().afterPinWrite = () => {
      w().afterPinWrite = null;
      w().on = false;
    };
    w().lines.onProbed(ID, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(w().store.get(ID)?.hostKeys ?? [], []);
    w().on = true;
    w().lines.onProbed(ID, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(w().store.get(ID)?.hostKeys, [KEY]);
  });

  test("自动换线：记下换了之后、重排路由读电脑列表的那一刻关了——不发换线通知、不报正在用哪条", async () => {
    await w().lines.choose(ID, HOME);
    w().medians.set(TS.address, 20);
    const reportsBefore = w().reports.length;
    let reads = 0;
    w().afterComputers = () => {
      reads += 1;
      if (reads === 2) w().on = false;
    };
    const change = await w().lines.failover(ID, { reason: "timeout", detail: "timed out" });
    assert.notEqual(change, null, "换线那一笔在关之前已经落了");
    assert.equal(w().events.length, 0);
    assert.equal(w().reports.length, reportsBefore);
  });

  test("贴邀请量别的线路：那条出示的公钥读回来的那一刻关了——不装临时公钥、不量", async () => {
    const FP = hostKeyFingerprint(KEY);
    w().medians.set(RELAY.address, 150);
    w().medians.set(DIRECT.address, 30);
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    const realOffered = w().offered;
    const offeredGet = realOffered.get.bind(realOffered);
    realOffered.get = (target: string) => {
      w().on = false;
      return offeredGet(target);
    };
    const result = await w().lines.invitation({ lines: [{ kind: "relay", ssh: RELAY.address }, { kind: "direct", ssh: DIRECT.address }], fingerprints: [FP] });
    assert.equal(w().temporaries, 0);
    assert.deepEqual(w().measured.map((target) => target.ssh), [RELAY.address]);
    const direct = result.outcome === "compared" ? result.lines.find((line) => line.ssh === DIRECT.address) : undefined;
    assert.equal(direct?.outcome === "unreachable" ? direct.detail : null, INTERCONNECT_OFF_DETAIL);
  });

  test("豁免：人在设置里移除这台（drop）关着也照删记录与公钥文件（团队同步里不再用这台的那一路，team-service 叫之前看开关）", async () => {
    w().lines.onProbed(ID, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.notEqual(await w().pins.read(ID), "");
    w().on = false;
    await w().lines.drop(ID);
    assert.equal(w().store.get(ID), null);
    assert.equal(await w().pins.read(ID), "");
  });
});

describe("默认用最好的那条", () => {
  test("量每一条、挑最好的能用的；结果与依据给页面；发一次通知", async () => {
    w().medians.set(HOME, 120);
    w().medians.set(DIRECT.address, 15);
    w().medians.set(TS.address, 40);
    const change = await w().lines.autoChoose(ID);
    assert.equal(change?.to, DIRECT.address);
    assert.equal(change?.by, "best");
    const view = await w().lines.list(ID);
    assert.deepEqual(
      view?.basis?.map((line) => [line.ssh, line.rank]),
      [
        [DIRECT.address, 1],
        [TS.address, 2],
        [HOME, 3],
      ],
    );
    assert.equal(w().events.length, 1);
  });

  test("人自己选过：不替他改", async () => {
    await w().lines.choose(ID, TS.address);
    w().medians.set(DIRECT.address, 1);
    assert.equal(await w().lines.autoChoose(ID), null);
    assert.equal(w().lines.route(HOME).target, TS.address);
  });
});

describe("贴邀请时量邀请里的每一条（还没加这台）", () => {
  const invite = [
    { kind: "relay" as const, ssh: RELAY.address },
    { kind: "direct" as const, ssh: DIRECT.address },
    { kind: "tailscale" as const, ssh: TS.address },
  ];
  const FP = hostKeyFingerprint(KEY);

  test("第一条照本机 known_hosts 量；别的出示的公钥在邀请的指纹里才量（临时只认这一把，量完就删）；挑最好的", async () => {
    w().medians.set(RELAY.address, 150);
    w().medians.set(DIRECT.address, 30);
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    w().offered.set(TS.address, { ok: true, type: "ssh-ed25519", fingerprint: hostKeyFingerprint(STRANGER), key: STRANGER });
    const result = await w().lines.invitation({ lines: invite, fingerprints: [FP] });
    assert.equal(result.outcome, "compared");
    if (result.outcome !== "compared") return;
    assert.equal(result.chosen, DIRECT.address);
    const byAddress = new Map(result.lines.map((line) => [line.ssh, line]));
    const stranger = byAddress.get(TS.address);
    assert.equal(stranger?.outcome === "unreachable" ? stranger.reason : null, "host-key-changed");
    assert.deepEqual(
      w().measured.map((target) => target.ssh),
      [RELAY.address, DIRECT.address],
    );
    assert.equal(w().measured[0]?.options, undefined);
    const direct = w().measured[1]?.options ?? [];
    assert.ok(direct.includes("StrictHostKeyChecking=yes"));
    assert.ok(direct.some((value) => value.startsWith("HostKeyAlias=orbita-line-invite-")));
    assert.equal(w().pinFilesDuringMeasure[1]?.length, 1);
    assert.deepEqual(await readdir(join(w().dir, "remote-lines")), []);
    assert.deepEqual(w().store.get(ID), null);
  });

  test("本机还没为第一条记下主机密钥、或记的不在邀请的指纹里：别的几条一条都不量、连主机密钥都不去读", async () => {
    w().homeMatches = false;
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    const result = await w().lines.invitation({ lines: invite, fingerprints: [FP] });
    assert.deepEqual(w().offeredAsked, []);
    assert.deepEqual(
      w().measured.map((target) => target.ssh),
      [RELAY.address],
    );
    assert.equal(result.outcome === "compared" ? result.lines.filter((line) => line.outcome === "unreachable" && line.reason === "host-key").length : -1, 2);
  });

  test("邀请里没有指纹：别的几条不量", async () => {
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    await w().lines.invitation({ lines: invite, fingerprints: [] });
    assert.deepEqual(w().offeredAsked, []);
    assert.deepEqual(w().homeAsked, []);
    assert.equal(w().measured.length, 1);
  });

  test("贴邀请时量的过了 30 分钟就不算数：加好这台后重新量、按现量的挑", async () => {
    w().medians.set(RELAY.address, 150);
    w().medians.set(DIRECT.address, 30);
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    await w().lines.invitation({ lines: invite, fingerprints: [FP] });
    w().clock.now += 31 * 60_000;
    w().medians.set(DIRECT.address, 300);
    w().medians.set(TS.address, 20);
    const change = await w().lines.joined(ID);
    assert.equal(change?.to, TS.address);
  });

  test("邀请里最好的那条不在这台记着的线路里：不用它", async () => {
    const elsewhere = "dev@198.51.100.9";
    w().medians.set(RELAY.address, 150);
    w().medians.set(elsewhere, 5);
    w().offered.set(elsewhere, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    const result = await w().lines.invitation({ lines: [...invite, { kind: "direct", ssh: elsewhere }], fingerprints: [FP] });
    assert.equal(result.outcome === "compared" ? result.chosen : null, elsewhere);
    assert.equal(await w().lines.joined(ID), null);
    assert.equal(w().lines.route(HOME).target, HOME);
  });

  test("加好这台后：照邀请时挑的那条（先连一次）默认用它，依据是邀请时量的", async () => {
    w().medians.set(RELAY.address, 150);
    w().medians.set(DIRECT.address, 30);
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    await w().lines.invitation({ lines: invite, fingerprints: [FP] });
    const change = await w().lines.joined(ID);
    assert.equal(change?.to, DIRECT.address);
    assert.equal(change?.by, "best");
    assert.equal(w().tested.at(-1)?.ssh, DIRECT.address);
    assertPinned(w().tested.at(-1)?.options, w().dir);
    assert.equal(w().lines.route(HOME).target, DIRECT.address);
    assert.deepEqual(w().edits, [`refresh ${ID}`]);
  });
});

describe("本机记的线路选择（remote-lines.json）", () => {
  test("读不出来、版本不对：当没选过；坏条目、坏公钥丢掉，好的留下", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-line-store-"));
    dirs.push(dir);
    const path = join(dir, "remote-lines.json");
    await writeFile(path, "{not json");
    assert.equal(new LineStore({ path }).all().size, 0);
    await writeFile(path, JSON.stringify({ v: 2, computers: { c1: { home: HOME, inUse: DIRECT.address } } }));
    assert.equal(new LineStore({ path }).all().size, 0);
    await writeFile(
      path,
      JSON.stringify({
        v: 1,
        computers: {
          c1: { home: HOME, inUse: DIRECT.address, by: "person", previous: "-oProxyCommand=x", hostKeys: [KEY, "ssh-ed25519 broken", 7], refused: [{ address: TS.address, at: 5, detail: "x" }, { address: 1 }] },
          "bad id!": { home: HOME },
          c2: { home: "-oProxyCommand=x" },
        },
      }),
    );
    const store = new LineStore({ path });
    assert.deepEqual([...store.all().keys()], ["c1"]);
    assert.deepEqual(store.get("c1"), { home: HOME, inUse: DIRECT.address, by: "person", previous: null, lastSwitch: null, hostKeys: [KEY], refused: [{ address: TS.address, at: 5, detail: "x" }] });
  });
});

describe("报给互联电脑：本机走的线路", () => {
  const target = (ssh: string, kind: "direct" | "tailscale" | "relay"): MeasureTarget => ({ ssh, host: "labbox", kind });

  test("量完正在用的那条：报种类与数字；量的是别的线路不报，没量成的不报", async () => {
    await w().lines.observe(measured(target(DIRECT.address, "direct"), 30));
    assert.deepEqual(w().reports, []);
    await w().lines.observe(unreachable(target(HOME, "relay"), "timeout"));
    assert.deepEqual(w().reports, []);
    await w().lines.observe(measured(target(HOME, "relay"), 180));
    assert.deepEqual(w().reports, [{ computerId: ID, inUse: HOME, line: { kind: "relay", medianMs: 180, lost: 0, at: 1 } }]);
  });

  test("人自己换、换回去、自动换、默认用最好的：每次都报换到的那条；量过就带上数字，没量过只带种类与换的时刻", async () => {
    w().medians.set(DIRECT.address, 15);
    w().medians.set(HOME, 150);
    await w().lines.autoChoose(ID);
    assert.deepEqual(w().reports.at(-1), { computerId: ID, inUse: DIRECT.address, line: { kind: "direct", medianMs: 15, lost: 0, at: 1 } });
    await w().lines.choose(ID, TS.address);
    assert.deepEqual(w().reports.at(-1), { computerId: ID, inUse: TS.address, line: { kind: "tailscale", medianMs: null, lost: null, at: w().clock.now } });
    await w().lines.back(ID);
    assert.deepEqual(w().reports.at(-1), { computerId: ID, inUse: DIRECT.address, line: { kind: "direct", medianMs: 15, lost: 0, at: 1 } });
    w().tests.set(TS.address, { ok: false, reason: "timeout", detail: "x" });
    await w().lines.failover(ID, { reason: "timeout", detail: "x" });
    assert.deepEqual(w().reports.at(-1), { computerId: ID, inUse: HOME, line: { kind: "relay", medianMs: 150, lost: 0, at: 1 } });
  });

  test("报的那一下出错：换线照样成", async () => {
    w().reportThrows = true;
    const chosen = await w().lines.choose(ID, TS.address);
    assert.equal(chosen.ok, true);
    assert.equal(w().lines.route(HOME).target, TS.address);
  });
});

/** 事件写成一行一个：start 0 ssh / echo 0 3 / done 0 measured / end */
function brief(event: LineProgressBody): string {
  if (event.type === "start") return `start ${String(event.line)}/${String(event.lines)} ${event.ssh}`;
  if (event.type === "echo") return `echo ${String(event.line)} ${String(event.n)}`;
  if (event.type === "done") return `done ${String(event.line)} ${event.result.outcome}`;
  if (event.type === "tried") return `tried ${String(event.line)} ${event.result.outcome}`;
  return `end${event.cancelled ? " cancelled" : ""}`;
}

function echoes(line: number): string[] {
  return Array.from({ length: 10 }, (_value, index) => `echo ${String(line)} ${String(index + 1)}`);
}

describe("量线路的进度（V0）", () => {
  const invite = [
    { kind: "relay" as const, ssh: RELAY.address },
    { kind: "direct" as const, ssh: DIRECT.address },
    { kind: "tailscale" as const, ssh: TS.address },
  ];
  const FP = hostKeyFingerprint(KEY);

  test("量邀请：按邀请里的先后一条接一条，连不上的、钥不对的也有开始与结果（没有来回），最后 end", async () => {
    w().medians.set(DIRECT.address, 30);
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    w().offered.set(TS.address, { ok: true, type: "ssh-ed25519", fingerprint: hostKeyFingerprint(STRANGER), key: STRANGER });
    const events: LineProgressBody[] = [];
    const result = await w().lines.invitation({ lines: invite, fingerprints: [FP] }, (event) => events.push(event));
    assert.deepEqual(events.map(brief), [
      `start 0/3 ${RELAY.address}`,
      "done 0 unreachable",
      `start 1/3 ${DIRECT.address}`,
      ...echoes(1),
      "done 1 measured",
      `start 2/3 ${TS.address}`,
      "done 2 unreachable",
      "end",
    ]);
    const done = events.find((event) => event.type === "done" && event.line === 1);
    const same = result.outcome === "compared" ? result.lines.find((line) => line.ssh === DIRECT.address) : undefined;
    assert.ok(done !== undefined && done.type === "done" && same !== undefined);
    assert.deepEqual({ ...done.result }, (({ rank: _rank, ...rest }) => rest)(same));
  });

  test("不给 sink：结果与给了的一样（事件是另加的）", async () => {
    w().medians.set(RELAY.address, 150);
    const plain = await w().lines.invitation({ lines: invite.slice(0, 1), fingerprints: [FP] });
    const withEvents = await w().lines.invitation({ lines: invite.slice(0, 1), fingerprints: [FP] }, () => undefined);
    assert.deepEqual(withEvents, plain);
  });

  test("收进度的一方抛错：量照样量完、结果照样回", async () => {
    w().medians.set(RELAY.address, 150);
    const result = await w().lines.invitation({ lines: invite.slice(0, 1), fingerprints: [FP] }, () => {
      throw new Error("renderer gone");
    });
    assert.equal(result.outcome === "compared" ? result.lines[0]?.outcome : null, "measured");
  });

  test("加好之后默认选最好的：对比的每条线路的进度，换好线之后才 end", async () => {
    w().medians.set(HOME, 150);
    w().medians.set(DIRECT.address, 20);
    w().medians.set(TS.address, 90);
    const events: string[] = [];
    let routedAtEnd: string | null = null;
    await w().lines.joined(ID, (event) => {
      events.push(brief(event));
      if (event.type === "end") routedAtEnd = w().lines.route(HOME).target;
    });
    assert.deepEqual(events, [
      `start 0/3 ${HOME}`,
      ...echoes(0),
      "done 0 measured",
      `start 1/3 ${DIRECT.address}`,
      ...echoes(1),
      "done 1 measured",
      `start 2/3 ${TS.address}`,
      ...echoes(2),
      "done 2 measured",
      "end",
    ]);
    assert.equal(routedAtEnd, DIRECT.address);
  });

  test("加好之后默认选最好的时人按了停：end 说停了", async () => {
    w().medians.set(HOME, 150);
    w().medians.set(TS.address, 90);
    w().stoppedAt.add(DIRECT.address);
    const events: string[] = [];
    await w().lines.joined(ID, (event) => events.push(brief(event)));
    assert.ok(events.includes("done 1 cancelled"), events.join(" | "));
    assert.equal(events.at(-1), "end cancelled");
    assert.equal(events.filter((event) => event.startsWith("end")).length, 1);
  });

  test("量邀请时人按了停：end 说停了；没停的同一份邀请 end 不说停", async () => {
    w().medians.set(DIRECT.address, 30);
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    w().stoppedAt.add(RELAY.address);
    const stopped: string[] = [];
    await w().lines.invitation({ lines: invite, fingerprints: [FP] }, (event) => stopped.push(brief(event)));
    assert.ok(stopped.includes("done 0 cancelled"), stopped.join(" | "));
    assert.equal(stopped.at(-1), "end cancelled");
    assert.equal(stopped.filter((event) => event.startsWith("end")).length, 1);
    w().stoppedAt.clear();
    w().medians.set(RELAY.address, 150);
    const plain: string[] = [];
    await w().lines.invitation({ lines: invite, fingerprints: [FP] }, (event) => plain.push(brief(event)));
    assert.equal(plain.at(-1), "end");
  });

  test("加好之后用的是邀请时量的结果、或只有一条线路、或人自己选过：只有一个 end", async () => {
    w().medians.set(RELAY.address, 150);
    w().medians.set(DIRECT.address, 30);
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    await w().lines.invitation({ lines: invite, fingerprints: [FP] });
    const reused: string[] = [];
    await w().lines.joined(ID, (event) => reused.push(brief(event)));
    assert.deepEqual(reused, ["end"]);

    const single = await makeWorld({ computers: [{ id: ID, home: HOME, lines: [RELAY], helper: "lines" }] });
    const alone: string[] = [];
    await single.lines.joined(ID, (event) => alone.push(brief(event)));
    assert.deepEqual(alone, ["end"]);
  });
});

describe("从邀请里的另一条加进来（V0）", () => {
  const invite = [
    { kind: "relay" as const, ssh: RELAY.address },
    { kind: "direct" as const, ssh: DIRECT.address },
    { kind: "tailscale" as const, ssh: TS.address },
  ];
  const FP = hostKeyFingerprint(KEY);

  test("量邀请时 joinedOver 那条照本机 known_hosts 量，别的（含第一条）只认邀请指纹里的钥；本机记的钥按它核", async () => {
    w().medians.set(RELAY.address, 20);
    w().medians.set(DIRECT.address, 150);
    w().offered.set(RELAY.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    w().offered.set(TS.address, { ok: true, type: "ssh-ed25519", fingerprint: hostKeyFingerprint(STRANGER), key: STRANGER });
    const result = await w().lines.invitation({ lines: invite, fingerprints: [FP], joinedOver: DIRECT.address });
    assert.equal(result.outcome === "compared" ? result.chosen : null, RELAY.address);
    assert.deepEqual(w().offeredAsked, [RELAY.address, TS.address]);
    assert.deepEqual(w().homeAsked.map((each) => each.home), [DIRECT.address]);
    const direct = w().measured.find((target) => target.ssh === DIRECT.address);
    const relay = w().measured.find((target) => target.ssh === RELAY.address);
    assert.equal(direct?.options, undefined, "the line joined over is checked against known_hosts like the first line used to be");
    assert.ok(relay?.options?.some((value) => value.startsWith("HostKeyAlias=orbita-line-invite-")));
  });

  test("从第 k 条加好之后：家地址是第 k 条；邀请时量的结果找得到（不重量）、按它默认用最好的；主机公钥经第 k 条读、按它的 known_hosts 核", async () => {
    const joined = await makeWorld({ computers: [{ id: ID, home: DIRECT.address, lines: [RELAY, DIRECT, TS], helper: "lines" }] });
    joined.medians.set(RELAY.address, 20);
    joined.medians.set(DIRECT.address, 150);
    joined.offered.set(RELAY.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    await joined.lines.invitation({ lines: invite, fingerprints: [FP], joinedOver: DIRECT.address });
    const measuredBefore = joined.measured.length;
    const change = await joined.lines.joined(ID);
    assert.equal(joined.measured.length, measuredBefore, "the invitation measurement is reused");
    assert.equal(change?.to, RELAY.address);
    assert.equal(change?.by, "best");
    assert.equal(joined.hostKeyReads, 1);
    assert.ok(joined.homeAsked.slice(1).every((each) => each.home === DIRECT.address));
    assert.equal(joined.tested.at(-1)?.ssh, RELAY.address);
    assertPinned(joined.tested.at(-1)?.options, joined.dir);
    assert.equal(joined.lines.route(DIRECT.address).target, RELAY.address);
    assert.equal((await joined.lines.list(ID))?.lines.find((line) => line.line.address === DIRECT.address)?.hostKey, "own");
  });

  test("不给 joinedOver：同以前，第一条是照 known_hosts 量的那条", async () => {
    w().medians.set(RELAY.address, 150);
    w().offered.set(DIRECT.address, { ok: true, type: "ssh-ed25519", fingerprint: FP, key: KEY });
    await w().lines.invitation({ lines: invite, fingerprints: [FP] });
    assert.deepEqual(w().offeredAsked, [DIRECT.address, TS.address]);
    assert.deepEqual(w().homeAsked.map((each) => each.home), [RELAY.address]);
  });
});
