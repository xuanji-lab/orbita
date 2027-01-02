import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CloudSetupService } from "./setup-service.ts";
import { ensureHelper, helperCommand, helperRemotePath, helperSha, helperStdin } from "./helper-client.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";
import { LineCheckService } from "./line-service.ts";
import { LinePins } from "./line-pins.ts";
import { LineStore } from "./line-store.ts";
import { linesComputerOf, LinesService } from "./lines.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, type TestRig } from "./test-rig.ts";
import { childEnv } from "../../shared/test-env.test-util.ts";

let rig: TestRig | null = null;
let home = "";
let helperPath = "";
const rigs: TestRig[] = [];

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);

/** 这条分支开始之前的那一版助手：旧版 Orbita 上传的就是它 */
const BASE = "5bf386bf";

function baseHelperSource(): string | null {
  const shown = spawnSync("git", ["show", `${BASE}:src/main/remote/helper.ts`], { encoding: "utf8", env: childEnv(), timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  if (shown.status !== 0) return null;
  const match = /export const HELPER_SOURCE: string = String\.raw`([^`]*)`;/.exec(shown.stdout);
  return match?.[1] ?? null;
}

const BASE_SOURCE = baseHelperSource();

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

beforeEach(async () => {
  rig = await makeTestRig();
  rigs.push(rig);
  home = rig.home;
  helperPath = await ensureHelper(rig.exec, "local");
});

after(async () => {
  for (const each of rigs) await each.cleanup();
});

async function runWith(path: string, cmd: string, args: Record<string, unknown>): Promise<Reply> {
  assert.ok(rig !== null);
  const result = await rig.exec({ target: "local", command: helperCommand(path), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
  const line = result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
  return JSON.parse(line) as Reply;
}

const run = (cmd: string, args: Record<string, unknown>): Promise<Reply> => runWith(helperPath, cmd, args);

function data(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

function failure(reply: Reply): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  return reply.error?.code ?? "";
}

async function team(): Promise<void> {
  data(await run("name-set", { identityId: ALEX, name: "Alex Lin" }));
  data(await run("name-set", { identityId: SAM, name: "Sam Lee" }));
}

const shared = (): string => join(home, ".orbita-shared");
const readJson = async (name: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(shared(), name), "utf8")) as Record<string, unknown>;

const TS = { kind: "tailscale", address: "dev@gpubox.example.ts.net" };
const DIRECT = { kind: "direct", address: "dev@192.0.2.10" };

describe("助手：一台互联电脑的几条线路", { skip: POSIX_ONLY }, () => {
  test("管理员先定第一条（route-set），再加两条：probe 带回三条、第一条在前；route.json 还是原来的样子，别的记在 lines.json", async () => {
    await team();
    data(await run("route-set", { identityId: ALEX, route: TS }));
    const added = data(await run("line-add", { identityId: ALEX, line: DIRECT }));
    assert.deepEqual(added["lines"], [TS, DIRECT]);
    data(await run("line-add", { identityId: ALEX, line: { kind: "direct", address: "dev@gpubox:2201" } }));
    assert.deepEqual(data(await run("probe", { identityId: ALEX }))["lines"], [TS, DIRECT, { kind: "direct", address: "dev@gpubox:2201" }]);
    const route = await readJson("route.json");
    assert.deepEqual(Object.keys(route), ["route"]);
    assert.deepEqual({ kind: (route["route"] as Record<string, unknown>)["kind"], address: (route["route"] as Record<string, unknown>)["address"] }, TS);
    const lines = (await readJson("lines.json"))["lines"] as Record<string, unknown>[];
    assert.deepEqual(
      lines.map((line) => [line["kind"], line["address"], line["addedBy"]]),
      [
        ["direct", "dev@192.0.2.10", ALEX],
        ["direct", "dev@gpubox:2201", ALEX],
      ],
    );
    assert.equal((await stat(join(shared(), "lines.json"))).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(shared())).filter((name) => name.includes(".tmp")), []);
  });

  test("还没有第一条时加的那条就是第一条（写进 route.json）", async () => {
    await team();
    assert.deepEqual(data(await run("line-add", { identityId: ALEX, line: TS }))["lines"], [TS]);
    assert.deepEqual(data(await run("probe", { identityId: ALEX }))["route"], TS);
    await assert.rejects(readFile(join(shared(), "lines.json"), "utf8"));
  });

  test("只有管理员能加、能删；成员改不了，什么都不变", async () => {
    await team();
    data(await run("route-set", { identityId: ALEX, route: TS }));
    data(await run("line-add", { identityId: ALEX, line: DIRECT }));
    const before = await readFile(join(shared(), "lines.json"), "utf8");
    assert.equal(failure(await run("line-add", { identityId: SAM, line: { kind: "direct", address: "dev@198.51.100.4" } })), "not-manager");
    assert.equal(failure(await run("line-remove", { identityId: SAM, address: "dev@192.0.2.10" })), "not-manager");
    assert.equal(await readFile(join(shared(), "lines.json"), "utf8"), before);
  });

  test("同一个地址（22 与不写算同一个）不能再加；至多 8 条；不合格的地址拒", async () => {
    await team();
    data(await run("route-set", { identityId: ALEX, route: TS }));
    assert.equal(failure(await run("line-add", { identityId: ALEX, line: { kind: "direct", address: "dev@gpubox.example.ts.net:22" } })), "duplicate");
    for (let index = 1; index <= 7; index += 1) data(await run("line-add", { identityId: ALEX, line: { kind: "direct", address: `dev@192.0.2.${String(index)}` } }));
    assert.equal(failure(await run("line-add", { identityId: ALEX, line: { kind: "direct", address: "dev@192.0.2.99" } })), "too-many");
    assert.equal(failure(await run("line-add", { identityId: ALEX, line: { kind: "direct", address: "-oProxyCommand=x" } })), "invalid");
    assert.equal((data(await run("probe", { identityId: ALEX }))["lines"] as unknown[]).length, 8);
  });

  test("删：删别的一条；删第一条时第二条补上来（写进 route.json）；只剩一条时不能删；没有的地址回 no-line", async () => {
    await team();
    data(await run("route-set", { identityId: ALEX, route: TS }));
    data(await run("line-add", { identityId: ALEX, line: DIRECT }));
    data(await run("line-add", { identityId: ALEX, line: { kind: "direct", address: "dev@198.51.100.4" } }));
    assert.equal(failure(await run("line-remove", { identityId: ALEX, address: "dev@203.0.113.1" })), "no-line");
    assert.deepEqual(data(await run("line-remove", { identityId: ALEX, address: "dev@198.51.100.4" }))["lines"], [TS, DIRECT]);
    assert.deepEqual(data(await run("line-remove", { identityId: ALEX, address: "dev@gpubox.example.ts.net" }))["lines"], [DIRECT]);
    const route = (await readJson("route.json"))["route"] as Record<string, unknown>;
    assert.equal(route["address"], DIRECT.address);
    assert.equal(failure(await run("line-remove", { identityId: ALEX, address: DIRECT.address })), "last-line");
    assert.deepEqual(data(await run("probe", { identityId: ALEX }))["lines"], [DIRECT]);
  });

  test("lines.json 里手写进去的坏条目、与第一条重复的：读的时候丢掉；没有第一条就一条都没有", async () => {
    await team();
    data(await run("route-set", { identityId: ALEX, route: TS }));
    await writeFile(
      join(shared(), "lines.json"),
      JSON.stringify({ lines: [{ kind: "direct", address: "dev@gpubox.example.ts.net" }, { kind: "wormhole", address: "dev@x" }, { kind: "direct", address: "-oX" }, DIRECT] }),
    );
    assert.deepEqual(data(await run("probe", { identityId: ALEX }))["lines"], [TS, DIRECT]);
    await writeFile(join(shared(), "route.json"), "{}");
    assert.deepEqual(data(await run("probe", { identityId: ALEX }))["lines"], []);
  });

  test("host-keys 带回整把公钥（「类型 本体」），指纹就是这把的", async () => {
    const keys = data(await run("host-keys", {}))["keys"];
    assert.ok(Array.isArray(keys));
    for (const item of keys as Record<string, unknown>[]) assert.match(String(item["key"]), /^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/]+=*$/);
  });
});

describe("新旧助手对着同一份数据：跑分支起点那一版助手（仓库里没有那个提交时跳过）", { skip: POSIX_ONLY }, () => {
  const needBase = (t: { skip: (message: string) => void }): string | null => {
    if (BASE_SOURCE === null) t.skip(`commit ${BASE} is not in this clone`);
    return BASE_SOURCE;
  };

  test("旧版 Orbita（旧助手）读新助手写下的几条线路：只看到第一条（route），别的不碍事", async (t) => {
    const source = needBase(t);
    if (source === null || rig === null) return;
    const old = await ensureHelper(rig.exec, "local", source);
    assert.notEqual(old, helperPath);
    await team();
    data(await run("route-set", { identityId: ALEX, route: TS }));
    data(await run("line-add", { identityId: ALEX, line: DIRECT }));
    const probed = data(await runWith(old, "probe", { identityId: ALEX }));
    assert.deepEqual(probed["route"], TS);
    assert.equal("lines" in probed, false);
    assert.equal(failure(await runWith(old, "line-add", { identityId: ALEX, line: DIRECT })), "unknown-command");
  });

  test("旧版 Orbita 的管理员改第一条（route-set）：只换第一条，lines.json 不动；新助手读的时候去掉重复的", async (t) => {
    const source = needBase(t);
    if (source === null || rig === null) return;
    const old = await ensureHelper(rig.exec, "local", source);
    await team();
    data(await run("route-set", { identityId: ALEX, route: TS }));
    data(await run("line-add", { identityId: ALEX, line: DIRECT }));
    const before = await readFile(join(shared(), "lines.json"), "utf8");
    data(await runWith(old, "route-set", { identityId: ALEX, route: DIRECT }));
    assert.equal(await readFile(join(shared(), "lines.json"), "utf8"), before);
    assert.deepEqual(data(await run("probe", { identityId: ALEX }))["lines"], [DIRECT]);
  });

  test("新版 Orbita 对着旧助手：探测里没有 lines（只认一条）；加线路说那边的助手太旧（unsupported），什么都没改", async (t) => {
    const source = needBase(t);
    if (source === null || rig === null) return;
    const testRig = rig;
    const old = await ensureHelper(testRig.exec, "local", source);
    const fresh = helperRemotePath(helperSha());
    const exec = (request: SshExecRequest) => testRig.exec({ ...request, command: request.command.replaceAll(fresh, old) });
    const setup = new CloudSetupService({ configPath: join(testRig.root, "config", "remote.json"), exec, requestSidebarSync: () => undefined });
    const settings = await setup.add({ name: "studio", ssh: "local", claudeConfigDir: null });
    const id = settings.computers[0]?.id ?? "";
    assert.ok((await setup.setName({ computerId: id, name: "Alex" })).ok);
    const me = (await setup.get()).computers[0]?.me?.id ?? "";
    data(await runWith(old, "route-set", { identityId: me, route: TS }));
    const probe = await setup.probe({ id });
    assert.equal(probe.reachable, true);
    assert.equal(probe.reachable && "lines" in probe, false);
    assert.deepEqual(probe.reachable ? probe.route : null, TS);
    const roster = (await setup.get()).computers[0]?.roster;
    assert.equal(roster?.lines, undefined);
    const added = await setup.lineAdd(id, { kind: "direct", address: DIRECT.address });
    assert.deepEqual(added.ok ? null : added.failure, "unsupported");
    await assert.rejects(readFile(join(shared(), "lines.json"), "utf8"));
    assert.deepEqual(data(await runWith(old, "probe", { identityId: me }))["route"], TS);
  });

  test("新版 Orbita 对着新助手：探测与名册缓存里都有 lines，加线路记在互联电脑上", async () => {
    assert.ok(rig !== null);
    const setup = new CloudSetupService({ configPath: join(rig.root, "config", "remote.json"), exec: rig.exec, requestSidebarSync: () => undefined });
    const settings = await setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null });
    const id = settings.computers[0]?.id ?? "";
    assert.ok((await setup.setName({ computerId: id, name: "Alex" })).ok);
    assert.deepEqual(await setup.lineAdd(id, { kind: "tailscale", address: TS.address }), { ok: true, lines: [TS] });
    assert.deepEqual(await setup.lineAdd(id, { kind: "direct", address: DIRECT.address }), { ok: true, lines: [TS, DIRECT] });
    assert.deepEqual((await setup.get()).computers[0]?.roster?.lines, [TS, DIRECT]);
    const removed = await setup.lineRemove(id, TS.address);
    assert.deepEqual(removed, { ok: true, lines: [DIRECT] });
    assert.deepEqual((await setup.get()).computers[0]?.roster?.route, DIRECT);
    const probe = await setup.probe({ id });
    assert.deepEqual(probe.reachable ? probe.lines : null, [DIRECT]);
  });
});

describe("兼容约定（不靠 git 历史）", { skip: POSIX_ONLY }, () => {
  const OLD_ROUTE_KEYS = ["address", "kind", "setBy", "updatedAt"];
  const OLD_RELAY_ROUTE_KEYS = ["address", "kind", "relay", "setBy", "updatedAt"];

  const storedRoute = async (): Promise<Record<string, unknown>> => {
    const raw = await readJson("route.json");
    assert.deepEqual(Object.keys(raw), ["route"]);
    return raw["route"] as Record<string, unknown>;
  };

  test("旧版 Orbita 读新助手的数据：route.json 始终是原来的样子、装着当前的第一条；probe 的 route 仍是原来的形状", async () => {
    await team();
    data(await run("line-add", { identityId: ALEX, line: TS }));
    assert.deepEqual(Object.keys(await storedRoute()).sort(), OLD_ROUTE_KEYS);
    data(await run("line-add", { identityId: ALEX, line: { kind: "relay", relay: { host: "relay.example.net", port: 2223, account: "tunnel" } } }));
    data(await run("line-add", { identityId: ALEX, line: DIRECT }));
    assert.equal((await storedRoute())["address"], TS.address);
    data(await run("line-remove", { identityId: ALEX, address: TS.address }));
    const promoted = await storedRoute();
    assert.deepEqual(Object.keys(promoted).sort(), OLD_RELAY_ROUTE_KEYS);
    assert.equal(promoted["kind"], "relay");
    const probed = data(await run("probe", { identityId: ALEX }));
    assert.deepEqual(Object.keys(probed["route"] as Record<string, unknown>).sort(), ["address", "kind", "relay"]);
    assert.deepEqual((probed["lines"] as unknown[])[0], probed["route"]);
  });

  test("管理员改第一条（route-set，旧版 Orbita 只会这一个）：只写 route.json，lines.json 一个字节都不动；改成某条另记的地址时读的时候去重", async () => {
    await team();
    data(await run("route-set", { identityId: ALEX, route: TS }));
    data(await run("line-add", { identityId: ALEX, line: DIRECT }));
    const before = await readFile(join(shared(), "lines.json"), "utf8");
    const mtime = (await stat(join(shared(), "lines.json"))).mtimeMs;
    data(await run("route-set", { identityId: ALEX, route: { kind: "direct", address: "dev@198.51.100.4" } }));
    data(await run("route-set", { identityId: ALEX, route: DIRECT }));
    assert.equal(await readFile(join(shared(), "lines.json"), "utf8"), before);
    assert.equal((await stat(join(shared(), "lines.json"))).mtimeMs, mtime);
    assert.deepEqual(data(await run("probe", { identityId: ALEX }))["lines"], [DIRECT]);
  });

  test("新版 Orbita 对着只认一条的助手（probe 里没有 lines、line-add 是不认得的命令）：只显示第一条一条；加线路说太旧（unsupported）", async () => {
    assert.ok(rig !== null);
    const configPath = join(rig.root, "old-helper-remote.json");
    const asked: string[] = [];
    const reply = (value: unknown): SshExecResult => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "", timedOut: false, spawnError: null });
    const exec = (request: SshExecRequest): Promise<SshExecResult> => {
      const call = helperRequestOf(request);
      if (call === null) return Promise.resolve({ code: 0, stdout: request.command.includes("printf 'home:") ? "home:/home/dev\npy3:yes\n" : "", stderr: "", timedOut: false, spawnError: null });
      asked.push(call.cmd);
      if (call.cmd === "probe") {
        return Promise.resolve(reply({ ok: true, data: { home: "/home/dev", claudePath: null, python3: true, people: [], me: { id: ALEX, name: "Alex" }, loginDirs: [], route: TS } }));
      }
      return Promise.resolve(reply({ ok: false, error: { code: "unknown-command", message: `unknown cmd: ${call.cmd}` } }));
    };
    await writeFile(configPath, JSON.stringify({ hosts: [{ id: "studio", name: "studio", ssh: TS.address, me: { id: ALEX, name: "Alex" } }] }));
    const setup = new CloudSetupService({ configPath, exec, requestSidebarSync: () => undefined });
    const probe = await setup.probe({ id: "studio" });
    assert.equal(probe.reachable, true, JSON.stringify(probe));
    assert.equal(probe.reachable && "lines" in probe, false);
    const computer = (await setup.get()).computers[0];
    assert.ok(computer !== undefined);
    assert.deepEqual(linesComputerOf(computer), { id: "studio", home: TS.address, lines: [TS], helper: "unknown" });
    const pins = new LinePins({ dir: join(rig.root, "pins") });
    const lines = new LinesService({
      computers: async () => (await setup.get()).computers.map(linesComputerOf),
      checks: new LineCheckService({ computer: () => Promise.resolve(null), measure: (target) => Promise.resolve({ ssh: target.ssh, kind: target.kind, measuredAt: 0, outcome: "cancelled" }) }),
      test: () => Promise.resolve({ ok: false, reason: "timeout", detail: "x" }),
      hostKeys: () => Promise.resolve([]),
      homeMatches: () => Promise.resolve(false),
      offered: () => Promise.resolve({ ok: false, reason: "timeout", detail: "x" }),
      add: (id, choice) => setup.lineAdd(id, choice),
      remove: (id, address) => setup.lineRemove(id, address),
      refresh: () => Promise.resolve(),
      store: new LineStore({ path: null }),
      pins,
      onSwitched: () => undefined,
    });
    lines.onProbed("studio", false);
    const view = await lines.list("studio");
    assert.deepEqual(
      view?.lines.map((line) => [line.line.address, line.recorded]),
      [[TS.address, true]],
    );
    assert.equal(view?.helper, "route-only");
    const added = await lines.add("studio", { kind: "direct", address: DIRECT.address });
    assert.deepEqual(added.ok ? null : added.failure, "unsupported");
    assert.deepEqual(asked.filter((cmd) => cmd === "line-add"), ["line-add"]);
    assert.equal((await setup.get()).computers[0]?.roster?.lines, undefined);
  });
});
