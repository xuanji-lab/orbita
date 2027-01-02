/**
 * 互联关着：启动时与开关一拨下去时不读互联的记录（remote.json、团队账）、不写线路公钥；开回来才读。
 * 读盘数的是本测试临时目录下经 node:fs/promises 的 readFile 与 node:fs 的 readFileSync（内置模块的导出换成数数的那一份）。
 * 关着仍会读的只有人在设置页点名要看的（「我」的名字那一行），那不在这里。
 */
import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeRemoteConfig } from "./config.ts";
import { createInterconnectSwitch, onceOn } from "./interconnect-switch.ts";
import { LinePins } from "./line-pins.ts";
import { LineCheckService } from "./line-service.ts";
import { LineStore } from "./line-store.ts";
import { LinesService } from "./lines.ts";
import { MirrorService } from "./mirror.ts";
import { SessionStore } from "../session/store.ts";
import { TeamService } from "./team-service.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { readSource } from "../../shared/source-text.test-util.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");

let root = "";
const reads: string[] = [];
const realReadFile = fsp.readFile;
const realReadFileSync = fs.readFileSync;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-off-reads-"));
  mock.method(fsp, "readFile", (...args: Parameters<typeof realReadFile>) => {
    const [path] = args;
    if (typeof path === "string" && path.startsWith(root)) reads.push(path);
    return realReadFile(...args);
  });
  mock.method(fs, "readFileSync", (...args: Parameters<typeof realReadFileSync>) => {
    const [path] = args;
    if (typeof path === "string" && path.startsWith(root)) reads.push(path);
    return realReadFileSync(...args);
  });
  syncBuiltinESMExports();
});

after(async () => {
  mock.restoreAll();
  syncBuiltinESMExports();
  await rm(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(ok: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const ME = "ab".repeat(16);
const WORKSPACE = "0a0a0a0a-0000-4000-8000-000000000001";

async function configured(name: string): Promise<{ dir: string; configPath: string }> {
  const dir = join(root, name);
  await mkdir(join(dir, "sessions"), { recursive: true });
  const configPath = join(dir, "remote.json");
  await writeFile(
    configPath,
    serializeRemoteConfig({
      hosts: [{ id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } }],
      links: [
        {
          linkId: "lk-0000000000000001",
          localWorkspaceId: WORKSPACE,
          computerId: "cloud-a",
          cloudWorkspaceId: "ws-0123456789ab",
          cloudWorkspaceName: "game",
          ownerId: ME,
          linkedAt: 1,
          pendingUnlink: false,
        },
      ],
    }),
  );
  return { dir, configPath };
}

const unreachable: SshExecutor = () =>
  Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null });

const readsUnder = (dir: string): string[] => reads.filter((path) => path.startsWith(dir));

describe("关着启动：不读互联的记录，开回来才读", () => {
  test("上传：start() 关着不读 remote.json；开回来读", async () => {
    const { dir, configPath } = await configured("mirror");
    const interconnect = createInterconnectSwitch(false);
    const mirror = new MirrorService({
      configPath,
      sessions: new SessionStore(join(dir, "sessions")),
      hasLocalWorkspace: () => Promise.resolve(true),
      clientVersion: "0.0.0-test",
      exec: unreachable,
      interconnect,
      tuning: { debounceMs: 10, maxDelayMs: 20, heartbeatMs: 600_000, backoffMs: [20, 40], reconcileMs: 3_600_000 },
    });
    try {
      await mirror.start();
      await sleep(100);
      assert.deepEqual(readsUnder(dir), []);
      interconnect.set(true);
      await waitFor(() => readsUnder(dir).includes(configPath), "开回来读 remote.json");
    } finally {
      await mirror.stop();
    }
  });

  test("团队：排期关着不读 remote.json 与团队账；开回来读", async () => {
    const { dir, configPath } = await configured("team");
    const interconnect = createInterconnectSwitch(false);
    const team = new TeamService({ configPath, exec: unreachable, storePath: join(dir, "remote-teams.json"), interconnect, localKeys: () => Promise.resolve([]) });
    const stop = team.startSchedule(10, 600_000);
    try {
      await sleep(150);
      assert.deepEqual(readsUnder(dir), []);
      interconnect.set(true);
      await waitFor(() => readsUnder(dir).includes(configPath), "开回来读 remote.json");
    } finally {
      await stop();
    }
  });

  test("线路：LineStore 建出来不读 remote-lines.json，第一次用到才读、只读一次", async () => {
    const dir = join(root, "lines");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "remote-lines.json");
    await writeFile(path, JSON.stringify({ v: 1, computers: {} }));
    const store = new LineStore({ path });
    assert.deepEqual(readsUnder(dir), []);
    assert.equal(store.get("cloud-a"), null);
    store.all();
    assert.deepEqual(readsUnder(dir), [path]);
  });

  test("线路：LinesService 建出来也不读 remote-lines.json；第一条 ssh 要路由时才读、只读一次，排的是记下的那条线路", async () => {
    const dir = join(root, "lines-service");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "remote-lines.json");
    const home = "dev@gpubox";
    const inUse = "dev@100.64.0.9";
    await writeFile(path, JSON.stringify({ v: 1, computers: { "cloud-a": { home, inUse, by: "person", previous: null, lastSwitch: null, hostKeys: [], refused: [] } } }));
    const fail = (): Promise<never> => Promise.reject(new Error("not in this test"));
    const lines = new LinesService({
      computers: () => Promise.resolve([]),
      checks: new LineCheckService({ computer: () => Promise.resolve(null), measure: fail }),
      test: fail,
      hostKeys: () => Promise.resolve([]),
      homeMatches: () => Promise.resolve(false),
      offered: fail,
      add: fail,
      remove: fail,
      refresh: fail,
      store: new LineStore({ path }),
      pins: new LinePins({ dir: join(dir, "remote-lines") }),
      onSwitched: () => undefined,
    });
    assert.deepEqual(readsUnder(dir), []);
    assert.equal(lines.route(home).target, inUse);
    assert.equal(lines.route(home).target, inUse);
    assert.deepEqual(readsUnder(dir), [path]);
  });

  test("启动时要做一次的（补「我」的名字、重写线路公钥）：关着不做，第一次打开时做一次，之后不再做", () => {
    const interconnect = createInterconnectSwitch(false);
    let ran = 0;
    onceOn(interconnect, () => {
      ran += 1;
    });
    assert.equal(ran, 0);
    interconnect.set(true);
    interconnect.set(false);
    interconnect.set(true);
    assert.equal(ran, 1);
    let now = 0;
    onceOn(createInterconnectSwitch(true), () => {
      now += 1;
    });
    assert.equal(now, 1);
  });

  test("接线：ipc.ts 里「我」的名字与线路初始化都经 onceOn；侧栏的关联、团队钩子关着不读", () => {
    const ipc = readSource(join(REPO, "src/main/remote/ipc.ts"));
    assert.match(ipc, /onceOn\(interconnect, \(\) => void me\.refresh\(\)/);
    assert.match(ipc, /onceOn\(interconnect, \(\) => void started\.init\(\)/);
    assert.doesNotMatch(ipc, /^\s+void me\.refresh\(\)\.catch/m);
    assert.doesNotMatch(ipc, /^\s+void lines\.init\(\)/m);
    const links = readSource(join(REPO, "src/renderer/src/shell/use-cloud-links.ts"));
    assert.match(links, /useEffect\(\(\) => \{\n\s+if \(!on\) return;[\s\S]*\}, \[on\]\);/);
    const teams = readSource(join(REPO, "src/renderer/src/features/remote/team-source.ts"));
    assert.match(teams, /useEffect\(\(\) => \{\n\s+if \(!on \|\| subscribed\) return;[\s\S]*\}, \[on\]\);/);
    assert.match(teams, /return on \? teams : null;/);
    const app = readSource(join(REPO, "src/renderer/src/App.tsx"));
    assert.match(app, /const FEATURES_UNKNOWN: [^=]+= \{ interconnect: false \};/);
    assert.match(app, /const features = featuresKnown \? \(settings\.features \?\? NO_FEATURES_SET\) : FEATURES_UNKNOWN;/);
    assert.match(app, /const interconnectOn = featuresKnown && featureOn\(settings, "interconnect"\);/);
    assert.match(app, /<FeaturesContext\.Provider value=\{features\}>/);
  });
});
