/**
 * 没配互联的人不为它付钱：没有互联电脑、没有团队时，侧栏同步不轮询（只在订阅时读一次 remote.json），
 * 团队同步不排定时器、不读公钥、不广播；加了第一台（本进程写 remote.json）或建了团队就开始，不用重启；去掉最后一台就停。
 * 读不出 remote.json 不等于没配：照常轮询 / 排下一轮，等读得出了照样同步。
 * 时间压短：侧栏 20 ms 一拍，团队首轮 20 ms、之后 30 ms 一拍。
 */
import { after, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { loadRemoteConfig, mutateRemoteConfig, serializeRemoteConfig, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { RemoteService } from "./service.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { TeamService } from "./team-service.ts";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function configPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-idle-"));
  dirs.push(dir);
  return join(dir, "remote.json");
}

const HOST: RemoteHostConfig = { id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: null };

const offline: SshExecutor = () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const addHost = (path: string): Promise<unknown> => mutateRemoteConfig(path, (config) => ({ ...config, hosts: [...config.hosts, HOST] }));
const dropHosts = (path: string): Promise<unknown> => mutateRemoteConfig(path, (config) => ({ ...config, hosts: [], links: [] }));

function sidebar(path: string, loadConfig?: () => Promise<RemoteConfig | null>): { service: RemoteService; reads: () => number; pushed: (RemoteSnapshot | null)[] } {
  let reads = 0;
  const pushed: (RemoteSnapshot | null)[] = [];
  const service = new RemoteService({
    configPath: path,
    exec: offline,
    intervalMs: 20,
    loadConfig: () => {
      reads += 1;
      return loadConfig === undefined ? loadRemoteConfig(path, () => undefined) : loadConfig();
    },
  });
  service.subscribe({}, (snapshot) => pushed.push(snapshot));
  return { service, reads: () => reads, pushed };
}

describe("侧栏同步：没有互联电脑不轮询", () => {
  test("没有 remote.json：订阅时读一次、推一份 null，之后十几拍里不再读、不再推", async () => {
    const path = await configPath();
    const { service, reads, pushed } = sidebar(path);
    await sleep(60);
    const settled = reads();
    assert.ok(settled <= 1, `启动读了 ${String(settled)} 次`);
    await sleep(300);
    assert.equal(reads(), settled);
    assert.deepEqual(pushed, [null]);
    service.stop();
  });

  test("加了第一台（本进程写 remote.json）：不用重启就按拍同步；去掉最后一台：停", async () => {
    const path = await configPath();
    const { service, reads } = sidebar(path);
    await sleep(60);
    const idle = reads();
    await addHost(path);
    await sleep(200);
    assert.ok(reads() - idle >= 4, `加了电脑之后只读了 ${String(reads() - idle)} 次`);
    await dropHosts(path);
    await sleep(60);
    const stopped = reads();
    await sleep(300);
    assert.equal(reads(), stopped);
    service.stop();
  });

  test("remote.json 在但一台电脑都没有（去掉过最后一台）：同样不轮询", async () => {
    const path = await configPath();
    await dropHosts(path);
    const { service, reads } = sidebar(path);
    await sleep(60);
    const settled = reads();
    await sleep(300);
    assert.equal(reads(), settled);
    service.stop();
  });

  test("启动时读 remote.json 失败一次（之后读得出、配了电脑）：轮询照旧，读得出后按拍同步", async () => {
    const path = await configPath();
    let calls = 0;
    const { service, reads } = sidebar(path, () => {
      calls += 1;
      if (calls === 1) return Promise.reject(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
      return Promise.resolve({ hosts: [HOST], links: [] });
    });
    await sleep(200);
    assert.ok(reads() >= 4, `读失败之后只读了 ${String(reads())} 次`);
    service.stop();
  });

  test("一直读不出：同一句失败只记一次；换了说法、或读成功过之后再失败，再记", async () => {
    const path = await configPath();
    const warned: string[] = [];
    const warn = mock.method(console, "warn", (...args: unknown[]) => void warned.push(args.map(String).join(" ")));
    let outcome: "busy" | "denied" | "ok" = "busy";
    const { service, reads } = sidebar(path, () => {
      if (outcome === "ok") return Promise.resolve({ hosts: [HOST], links: [] });
      const code = outcome === "busy" ? "EBUSY" : "EPERM";
      return Promise.reject(Object.assign(new Error(`${code}: remote.json`), { code }));
    });
    try {
      await sleep(150);
      assert.ok(reads() >= 4, `只读了 ${String(reads())} 次`);
      const failures = (): string[] => warned.filter((line) => line.includes("读 remote.json 失败"));
      assert.deepEqual(failures(), ["[remote] 读 remote.json 失败：EBUSY: remote.json"]);
      outcome = "denied";
      await sleep(100);
      assert.deepEqual(failures().slice(1), ["[remote] 读 remote.json 失败：EPERM: remote.json"]);
      outcome = "ok";
      await sleep(100);
      outcome = "denied";
      await sleep(100);
      assert.deepEqual(failures().slice(2), ["[remote] 读 remote.json 失败：EPERM: remote.json"]);
    } finally {
      warn.mock.restore();
      service.stop();
    }
  });
});

function team(path: string): { service: TeamService; keyReads: () => number; broadcasts: () => number; stop: () => void } {
  let keyReads = 0;
  let broadcasts = 0;
  const service = new TeamService({
    configPath: path,
    exec: offline,
    storePath: null,
    localKeys: () => {
      keyReads += 1;
      return Promise.resolve([]);
    },
    onChanged: () => {
      broadcasts += 1;
    },
  });
  const stop = service.startSchedule(20, 30);
  return { service, keyReads: () => keyReads, broadcasts: () => broadcasts, stop };
}

describe("团队同步：没有电脑、没有团队不排定时器", () => {
  test("没配互联：几十拍里不读公钥、不广播；设置页要一次同步也不读公钥", async () => {
    const { service, keyReads, broadcasts, stop } = team(await configPath());
    await sleep(400);
    assert.equal(keyReads(), 0);
    assert.equal(broadcasts(), 0);
    assert.equal((await service.sync()).ok, true);
    assert.equal(keyReads(), 0);
    stop();
  });

  test("加了第一台：首轮照排（读公钥、广播），之后按拍；去掉最后一台：停", async () => {
    const path = await configPath();
    const { keyReads, broadcasts, stop } = team(path);
    await sleep(100);
    assert.equal(broadcasts(), 0);
    await addHost(path);
    await sleep(250);
    assert.ok(keyReads() >= 2, `只读了 ${String(keyReads())} 次公钥`);
    assert.ok(broadcasts() >= 2, `只广播了 ${String(broadcasts())} 次`);
    await dropHosts(path);
    await sleep(100);
    const settled = broadcasts();
    await sleep(300);
    assert.equal(broadcasts(), settled);
    stop();
  });

  test("建了团队（还没有电脑）：也开始按拍同步", async () => {
    const { service, broadcasts, stop } = team(await configPath());
    await sleep(100);
    assert.equal(broadcasts(), 0);
    const created = await service.create("Lab", "Alex");
    assert.equal(created.ok, true);
    const afterCreate = broadcasts();
    await sleep(250);
    assert.ok(broadcasts() - afterCreate >= 2, `建团队之后只广播了 ${String(broadcasts() - afterCreate)} 次`);
    stop();
  });

  test("启动排期时 remote.json 读不出（之后被别的进程写好、配了电脑）：照排下一轮，读得出后按拍同步", async () => {
    const path = await configPath();
    await mkdir(path);
    const { keyReads, broadcasts, stop } = team(path);
    await sleep(60);
    await rm(path, { recursive: true });
    await writeFile(path, serializeRemoteConfig({ hosts: [HOST], links: [] }));
    await sleep(250);
    assert.ok(keyReads() >= 2, `读得出之后只读了 ${String(keyReads())} 次公钥`);
    assert.ok(broadcasts() >= 2, `读得出之后只广播了 ${String(broadcasts())} 次`);
    stop();
  });
});
