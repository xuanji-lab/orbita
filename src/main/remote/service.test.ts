import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { mutateRemoteConfig, readRemoteConfigState, readWritableConfig, RemoteConfigDamaged, saveRemoteConfig, type RemoteConfig, type RemoteConfigState } from "./config.ts";
import { RemoteService, type HostListed } from "./service.ts";
import { createInterconnectSwitch } from "./interconnect-switch.ts";
import { LastSyncStore } from "./last-sync.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";

const SAM_ID = "b".repeat(32);
const CONFIG: RemoteConfig = {
  hosts: [{ id: "gpubox", name: "gpubox", ssh: "100.64.0.10", claudeConfigDir: null, claudePath: null, me: { id: "a".repeat(32), name: "Alex Lin" } }],
  links: [],
};

function okResult(data: unknown): SshExecResult {
  return { code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null };
}

function makeExec(state: { title: string; samName?: string }): { exec: (request: SshExecRequest) => Promise<SshExecResult>; listCalls: () => number } {
  let listCalls = 0;
  const exec = (request: SshExecRequest): Promise<SshExecResult> => {
    if (request.command.startsWith("test -f") || request.command.startsWith("mkdir -p")) return Promise.resolve(okResult(null));
    if (request.command.startsWith("python3 ")) {
      listCalls += 1;
      return Promise.resolve(
        okResult({
          me: { id: "a".repeat(32), name: "Alex Lin" },
          workspaces: [
            {
              id: "ws-ddpm",
              dir: "/home/dev/ddpm",
              name: "ddpm",
              missing: false,
              sessions: [
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  title: state.title,
                  state: "waiting",
                  lastActiveAt: 1_799_999_000_000, // 固定值：内容指纹不因它变
                  author: state.samName === undefined ? null : { id: SAM_ID, name: state.samName },
                },
              ],
            },
          ],
        }),
      );
    }
    return Promise.resolve({ code: 2, stdout: "", stderr: "不认识", timedOut: false, spawnError: null });
  };
  return { exec, listCalls: () => listCalls };
}

/** key 当 webContents 用（对象身份） */
function makeSubscriber(): { key: object; pushed: (RemoteSnapshot | null)[]; sink: (snapshot: RemoteSnapshot | null) => void } {
  const pushed: (RemoteSnapshot | null)[] = [];
  return { key: {}, pushed, sink: (snapshot) => pushed.push(snapshot) };
}

function makeService(overrides: {
  config?: RemoteConfig | null;
  exec?: (request: SshExecRequest) => Promise<SshExecResult>;
  intervalMs?: number;
  heartbeatMs?: number;
  loadConfig?: () => Promise<RemoteConfig | null>;
}): RemoteService {
  return new RemoteService({
    configPath: "/nonexistent/remote.json",
    exec: overrides.exec ?? makeExec({ title: "会话" }).exec,
    intervalMs: overrides.intervalMs ?? 30,
    heartbeatMs: overrides.heartbeatMs ?? 60_000,
    loadConfig: overrides.loadConfig ?? (() => Promise.resolve(overrides.config === undefined ? CONFIG : overrides.config)),
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("RemoteService", () => {
  test("没配置：list 回 null；订阅者收到一份 null（结束「读取中」）", async () => {
    const service = makeService({ config: null });
    assert.equal(await service.list(), null);
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(40);
    assert.deepEqual(sub.pushed, [null]);
    service.stop();
  });

  test("第一次 list 现同步；之后 list 直接回最近快照（不再同步）", async () => {
    const exec = makeExec({ title: "会话" });
    const service = makeService({ exec: exec.exec });
    const first = await service.list();
    assert.equal(first?.workspaces.length, 1);
    assert.equal(exec.listCalls(), 1);
    const second = await service.list();
    assert.equal(exec.listCalls(), 1);
    assert.equal(second?.workspaces[0]?.sessions[0]?.title, "会话");
    service.stop();
  });

  test("订阅期间按间隔同步、变了才推；退订后不再推", async () => {
    const state = { title: "第一版" };
    const service = makeService({ exec: makeExec(state).exec, intervalMs: 25 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(60);
    assert.ok(sub.pushed.length >= 1, "订阅后立刻同步推了一份");
    const after = sub.pushed.length;
    await sleep(80); // 内容没变：不再推
    assert.equal(sub.pushed.length, after);
    state.title = "第二版";
    await sleep(80); // 变了：推新快照
    assert.ok(sub.pushed.length > after);
    assert.equal(sub.pushed.at(-1)?.workspaces[0]?.sessions[0]?.title, "第二版");
    service.unsubscribe(sub.key);
    const stopped = sub.pushed.length;
    state.title = "第三版";
    await sleep(80);
    assert.equal(sub.pushed.length, stopped);
    assert.equal(service.subscriberCount, 0);
    service.stop();
  });

  test("重复订阅同一个 key：不重复计数，但立刻再推一份当前快照（页面重载的场景）", async () => {
    const service = makeService({ intervalMs: 25 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(50);
    assert.equal(sub.pushed.length, 1);
    assert.equal(service.subscriberCount, 1);
    service.subscribe(sub.key, sub.sink); // 同一个 key 再来：不新开订阅
    assert.equal(service.subscriberCount, 1);
    assert.equal(sub.pushed.length, 2); // 但当前快照立刻又推了一份
    assert.equal(sub.pushed.at(-1)?.workspaces[0]?.name, "ddpm");
    service.stop();
  });

  test("已同步后新订阅者加入：立刻只推给它，不打扰老订阅者；两个订阅者都收变更", async () => {
    const state = { title: "第一版" };
    const service = makeService({ exec: makeExec(state).exec, intervalMs: 25 });
    const a = makeSubscriber();
    service.subscribe(a.key, a.sink);
    await sleep(50);
    const aAfterFirst = a.pushed.length;
    const b = makeSubscriber();
    service.subscribe(b.key, b.sink);
    assert.equal(b.pushed.length, 1);
    assert.equal(b.pushed[0]?.workspaces[0]?.sessions[0]?.title, "第一版");
    assert.equal(a.pushed.length, aAfterFirst);
    assert.equal(service.subscriberCount, 2);
    state.title = "第二版";
    await sleep(80);
    assert.equal(a.pushed.at(-1)?.workspaces[0]?.sessions[0]?.title, "第二版");
    assert.equal(b.pushed.at(-1)?.workspaces[0]?.sessions[0]?.title, "第二版");
    service.stop();
  });

  test("订阅者销毁（页面重载 / 崩溃）：计数归零、停止轮询", async () => {
    const state = { title: "第一版" };
    const service = makeService({ exec: makeExec(state).exec, intervalMs: 25 });
    const a = makeSubscriber();
    const b = makeSubscriber();
    service.subscribe(a.key, a.sink);
    service.subscribe(b.key, b.sink);
    await sleep(50);
    service.unsubscribe(a.key); // a 的 sender destroyed，ipc 层代为退订
    assert.equal(service.subscriberCount, 1);
    service.unsubscribe(b.key);
    assert.equal(service.subscriberCount, 0);
    const bAfter = b.pushed.length;
    state.title = "第二版";
    await sleep(80);
    assert.equal(b.pushed.length, bAfter);
    service.stop();
  });

  test("retry 立刻重新同步（list 有最近快照时不再问）", async () => {
    const exec = makeExec({ title: "会话" });
    const service = makeService({ exec: exec.exec });
    await service.list();
    assert.equal(exec.listCalls(), 1);
    await service.list();
    assert.equal(exec.listCalls(), 1);
    const snapshot = await service.retry({ host: "gpubox", dir: "/home/dev/ddpm" });
    assert.equal(exec.listCalls(), 2);
    assert.equal(snapshot?.workspaces[0]?.connection.status, "online");
    assert.equal(snapshot?.workspaces[0]?.me, "a".repeat(32));
    service.stop();
  });

  test("有人改了名（名册里的名字变了）：快照内容变了，推给订阅者，过去的会话换成新名字", async () => {
    const state = { title: "会话", samName: "Sam Lee" };
    const service = makeService({ exec: makeExec(state).exec, intervalMs: 20 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(60);
    assert.equal(sub.pushed.at(-1)?.workspaces[0]?.sessions[0]?.author?.name, "Sam Lee");
    const before = sub.pushed.length;
    state.samName = "Samantha";
    await sleep(80);
    assert.ok(sub.pushed.length > before);
    assert.deepEqual(sub.pushed.at(-1)?.workspaces[0]?.sessions[0]?.author, { id: SAM_ID, name: "Samantha" });
    service.stop();
  });

  test("设置里改过名：快照用现在的名字、带 renamed；没改过名的不带", async () => {
    const host = CONFIG.hosts[0];
    assert.ok(host !== undefined);
    const renamedConfig: RemoteConfig = { hosts: [{ ...host, name: "gpu-2", formerNames: ["gpubox"] }], links: [] };
    const renamedService = makeService({ config: renamedConfig });
    const after = await renamedService.list();
    assert.deepEqual(after?.renamed, { gpubox: "gpu-2" });
    assert.equal(after?.workspaces[0]?.host, "gpu-2");
    renamedService.stop();
    const plain = makeService({});
    const snapshot = await plain.list();
    assert.ok(snapshot !== null && !("renamed" in snapshot));
    plain.stop();
  });

  test("内容长时间没变：按心跳间隔补推一次（刷新「上次同步」显示）", async () => {
    const service = makeService({ intervalMs: 20, heartbeatMs: 70 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(160);
    service.stop();
    assert.ok(sub.pushed.length >= 2, `心跳该补推：${sub.pushed.length}`);
    assert.ok(sub.pushed.length <= 5, `心跳不该变成每次都推：${sub.pushed.length}`);
  });

  test("配置文件被删：推一次 null，list 回 null，停了轮询；配置回来后的下一次同步照推", async () => {
    let config: RemoteConfig | null = CONFIG;
    const service = makeService({ loadConfig: () => Promise.resolve(config), intervalMs: 25 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(50);
    assert.equal(sub.pushed.length, 1);
    config = null;
    await sleep(60);
    assert.deepEqual(sub.pushed.at(-1), null);
    assert.equal(await service.list(), null);
    config = CONFIG; // 配置回来：内容指纹从 null 重建，照推
    await service.sync();
    assert.equal(sub.pushed.at(-1)?.workspaces[0]?.name, "ddpm");
    service.stop();
  });
});

describe("RemoteService 给 read_others 的两样：同步时刻与连不上的细分原因", () => {
  test("连不上的那台记下细分原因与原话（快照里只有粗码）；下次连上就清掉；lastSyncAt 跟着每次同步走", async () => {
    let clock = 1_000;
    let reachable = false;
    const ok = makeExec({ title: "t" });
    const service = new RemoteService({
      configPath: "/nonexistent",
      loadConfig: () => Promise.resolve(CONFIG),
      now: () => clock,
      exec: (request) =>
        reachable
          ? ok.exec(request)
          : Promise.resolve({ code: 255, stdout: "", stderr: "dev@100.64.0.10: Permission denied (publickey).", timedOut: false, spawnError: null }),
    });
    assert.equal(service.lastSyncAt, null);
    const offline = await service.sync();
    assert.deepEqual(offline?.workspaces, []);
    assert.equal(service.lastSyncAt, 1_000);
    assert.deepEqual(service.hostFailures.get("gpubox"), { reason: "no-key", detail: "dev@100.64.0.10: Permission denied (publickey)." });
    reachable = true;
    clock = 2_000;
    await service.sync();
    assert.equal(service.lastSyncAt, 2_000);
    assert.equal(service.hostFailures.size, 0);
    service.stop();
  });
});

describe("RemoteService 报给引用者对账的那一份", () => {
  test("同步上了：报这台列出的会话 id；同步到一半关了互联的那一轮什么都不报", async () => {
    const interconnect = createInterconnectSwitch(true);
    const base = makeExec({ title: "会话" });
    let switchOff = false;
    const exec = async (request: SshExecRequest): Promise<SshExecResult> => {
      const result = await base.exec(request);
      if (switchOff && request.command.startsWith("python3 ")) interconnect.set(false);
      return result;
    };
    const reports: { listed: readonly HostListed[]; failed: readonly string[] }[] = [];
    const service = new RemoteService({
      configPath: "/nonexistent/remote.json",
      exec,
      intervalMs: 60_000,
      loadConfig: () => Promise.resolve(CONFIG),
      interconnect,
      onHostsListed: (listed, _at, failed) => reports.push({ listed, failed }),
    });
    try {
      await service.sync();
      assert.equal(reports.length, 1);
      assert.deepEqual(reports[0]?.listed.map((entry) => [entry.hostId, entry.listing.flatMap((workspace) => workspace.sessions)]), [["gpubox", ["11111111-1111-4111-8111-111111111111"]]]);
      assert.deepEqual(reports[0]?.failed, []);
      switchOff = true;
      await service.sync();
      assert.equal(interconnect.on(), false);
      assert.equal(reports.length, 1, "关了互联的那一轮不报");
    } finally {
      service.stop();
    }
  });
});

describe("RemoteService 启动后第一轮读上次同步的那份", () => {
  test("读 remote.json 的那一会儿关了互联：不清掉已经不在配置里的那几份；开回来那一轮才清", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-last-sync-off-"));
    const stale = join(dir, "cloud-gone.json");
    await writeFile(stale, "{}");
    const interconnect = createInterconnectSwitch(true);
    let offOnLoad = true;
    const lastSync = new LastSyncStore({ dir });
    const service = new RemoteService({
      configPath: "/nonexistent/remote.json",
      exec: makeExec({ title: "会话" }).exec,
      intervalMs: 60_000,
      interconnect,
      lastSync,
      loadConfig: () => {
        if (offOnLoad) {
          offOnLoad = false;
          interconnect.set(false);
        }
        return Promise.resolve(CONFIG);
      },
    });
    try {
      await service.sync();
      assert.deepEqual(await readdir(dir), ["cloud-gone.json"], "关着不清");
      interconnect.set(true);
      await service.sync();
      assert.equal((await readdir(dir)).includes("cloud-gone.json"), false, "开回来清掉");
    } finally {
      service.stop();
      await lastSync.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("启动后第一轮读上次同步的那份，读到一半关了（B-4）：删到哪停在哪、这次读的不算；开回来那一轮照读", () => {
  const offline = (): Promise<SshExecResult> => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host 100.64.0.10 port 22: Connection timed out", timedOut: false, spawnError: null });

  async function seeded(): Promise<{ dir: string; stale: string }> {
    const dir = await mkdtemp(join(tmpdir(), "orbita-last-sync-off-"));
    const lastSync = new LastSyncStore({ dir });
    const first = new RemoteService({ configPath: "/nonexistent/remote.json", exec: makeExec({ title: "会话" }).exec, intervalMs: 60_000, interconnect: createInterconnectSwitch(true), lastSync, loadConfig: () => Promise.resolve(CONFIG) });
    try {
      await first.sync();
    } finally {
      first.stop();
      await lastSync.flush();
    }
    const stale = join(dir, "cloud-gone.json");
    await writeFile(stale, "{}");
    return { dir, stale };
  }

  /** 读那个目录 / 读 gpubox 那一份读完、交回之前关掉 */
  function offAfter(method: "readdir" | "readFile", matches: (path: string) => boolean, interconnect: ReturnType<typeof createInterconnectSwitch>): () => void {
    const real = fsp[method] as (...args: unknown[]) => Promise<unknown>;
    let done = false;
    mock.method(fsp, method, async (...args: unknown[]) => {
      const out = await real(...args);
      if (!done && typeof args[0] === "string" && matches(args[0])) {
        done = true;
        interconnect.set(false);
      }
      return out;
    });
    syncBuiltinESMExports();
    return () => {
      mock.restoreAll();
      syncBuiltinESMExports();
    };
  }

  for (const [label, method, matches] of [
    ["列目录（retain 的 readdir）", "readdir", (dir: string) => (path: string) => path === dir],
    ["读 gpubox 那一份（load 的 readFile）", "readFile", (dir: string) => (path: string) => dirname(path) === dir && path.endsWith(".json") && !path.endsWith("cloud-gone.json")],
  ] as const) {
    test(`${label}读完那一刻关了：之后不再删；开回来、那台连不上的那一轮，上次同步的那份照样读进来（显示离线前的内容）`, async () => {
      const { dir, stale } = await seeded();
      const files = (await readdir(dir)).sort();
      assert.equal(files.length, 2);
      const interconnect = createInterconnectSwitch(true);
      const lastSync = new LastSyncStore({ dir });
      const service = new RemoteService({ configPath: "/nonexistent/remote.json", exec: offline, intervalMs: 60_000, interconnect, lastSync, loadConfig: () => Promise.resolve(CONFIG) });
      const restore = offAfter(method, matches(dir), interconnect);
      try {
        await service.sync();
      } finally {
        restore();
      }
      try {
        assert.equal(interconnect.on(), false);
        if (method === "readdir") assert.deepEqual((await readdir(dir)).sort(), files, "关了之后一份都不删");
        interconnect.set(true);
        const after = await service.sync();
        assert.equal((await readdir(dir)).includes(stale.slice(dir.length + 1)), false, "开回来那一轮清掉");
        assert.deepEqual(after?.workspaces.flatMap((workspace) => workspace.sessions.map((session) => session.title)), ["会话"], "读进来了上次同步的那份");
      } finally {
        service.stop();
        await lastSync.flush();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("remote.json 在却读不出来：快照带 configUnreadable，修好之后照常的下一轮就换回真的内容，不用重启", () => {
  test("启动时就坏着 → 推出去的快照带标记 → 修好 → 下一轮推一份不带标记、有真内容的", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-remote-unreadable-"));
    const configPath = join(dir, "remote.json");
    await writeFile(configPath, '{"hosts": [{"id": "gpubox", 写坏');
    const warned = mock.method(console, "warn", () => undefined);
    const service = new RemoteService({ configPath, exec: makeExec({ title: "会话" }).exec, intervalMs: 25, heartbeatMs: 60_000 });
    const sub = makeSubscriber();
    try {
      service.subscribe(sub.key, sub.sink);
      await sleep(60);
      const first = sub.pushed.at(-1);
      assert.equal(first?.configUnreadable, true);
      assert.deepEqual(first?.workspaces, []);
      await saveRemoteConfig(configPath, CONFIG);
      await sleep(120);
      const repaired = sub.pushed.at(-1);
      assert.equal(repaired?.configUnreadable, undefined);
      assert.equal(repaired?.workspaces.length, 1);
    } finally {
      service.stop();
      warned.mock.restore();
    }
  });

  test("只有一条关联读不出来（电脑都读得出）：同样的工作区带着标记；修好那一条 → 工作区一样也推一份不带标记的", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-remote-unreadable-"));
    const configPath = join(dir, "remote.json");
    await saveRemoteConfig(configPath, CONFIG);
    const good = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    await writeFile(configPath, JSON.stringify({ ...good, links: [{ linkId: "lk-0123456789abcdef", ownerId: 7 }] }));
    const warned = mock.method(console, "warn", () => undefined);
    const service = new RemoteService({ configPath, exec: makeExec({ title: "会话" }).exec, intervalMs: 25, heartbeatMs: 60_000 });
    const sub = makeSubscriber();
    try {
      service.subscribe(sub.key, sub.sink);
      await sleep(80);
      assert.equal(sub.pushed.at(-1)?.configUnreadable, true);
      assert.equal(sub.pushed.at(-1)?.workspaces.length, 1);
      await saveRemoteConfig(configPath, CONFIG);
      await sleep(150);
      assert.equal(sub.pushed.at(-1)?.configUnreadable, undefined, "只变了标记也推");
      assert.equal(sub.pushed.at(-1)?.workspaces.length, 1);
    } finally {
      service.stop();
      warned.mock.restore();
    }
  });
});

describe("remote.json 在却打不开（别的程序独占、没权限）：同读不出来，快照带标记、不抛；放开之后照常的下一轮去掉", () => {
  /** 读 remote.json 时系统报 code（注入，Linux、macOS、Windows 上同一个意思）；held 为 false 时照常读 */
  function lockRead(configPath: string, code: string): { set: (held: boolean) => void; restore: () => void } {
    let held = true;
    const real = fsp.readFile;
    mock.method(fsp, "readFile", (async (path: unknown, ...rest: unknown[]) => {
      if (held && path === configPath) throw Object.assign(new Error(`${code}: resource busy or locked, open '${configPath}'`), { code });
      return (real as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof fsp.readFile);
    syncBuiltinESMExports();
    return {
      set: (next) => void (held = next),
      restore: () => {
        mock.restoreAll();
        syncBuiltinESMExports();
      },
    };
  }

  for (const code of ["EBUSY", "EPERM", "EACCES"]) {
    test(`${code}：启动时就打不开 → list() 第一次、第二次都回带标记的快照，不抛；放开 → 照常的下一轮换回真内容；运行中又打不开 → 照常的一轮带标记，list() 也是；remote.json 照样写不进`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "orbita-remote-locked-"));
      const configPath = join(dir, "remote.json");
      await saveRemoteConfig(configPath, CONFIG);
      const before = await readFile(configPath, "utf8");
      const warned = mock.method(console, "warn", () => undefined);
      const lock = lockRead(configPath, code);
      const service = new RemoteService({ configPath, exec: makeExec({ title: "会话" }).exec, intervalMs: 25, heartbeatMs: 60_000 });
      const sub = makeSubscriber();
      const latest = (): RemoteSnapshot | null | undefined => sub.pushed.at(-1);
      try {
        for (const call of ["first", "second"]) {
          const listed = await service.list();
          assert.equal(listed?.configUnreadable, true, `${call}: list() says it can't be read (${JSON.stringify(listed)})`);
          assert.deepEqual(listed?.workspaces, []);
        }
        await assert.rejects(mutateRemoteConfig(configPath, (config) => config), (error: unknown) => error instanceof RemoteConfigDamaged && error.unopened === code && !error.message.includes(code), "writing still refuses, without the system's words");
        const gate = await readWritableConfig(configPath);
        assert.equal(gate.ok ? "ok" : gate.failure, "config-damaged", "naming and adding refuse before sending, with the same sentence");
        service.subscribe(sub.key, sub.sink);
        lock.set(false);
        for (let i = 0; i < 400 && !(latest()?.configUnreadable !== true && latest()?.workspaces.length === 1); i += 1) await sleep(10);
        assert.equal(latest()?.configUnreadable, undefined, "released: the ordinary round clears it");
        assert.equal(latest()?.workspaces.length, 1);
        lock.set(true);
        for (let i = 0; i < 400 && latest()?.configUnreadable !== true; i += 1) await sleep(10);
        assert.equal(latest()?.configUnreadable, true, "locked while running: the ordinary round flags it");
        assert.equal((await service.list())?.configUnreadable, true, "and list() too");
        lock.set(false);
        for (let i = 0; i < 400 && latest()?.configUnreadable === true; i += 1) await sleep(10);
        assert.equal(latest()?.configUnreadable, undefined);
        assert.equal(await readFile(configPath, "utf8"), before, "the file was never written");
      } finally {
        service.stop();
        lock.restore();
        warned.mock.restore();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("一次读给一个结论：快照里的内容与「读不读得出来」出自同一次读 remote.json", () => {
  /** 读 remote.json 那一步之后、用它之前停一下，让 between 在这时改盘上的文件；reads 数读了几次 */
  function pausedReads(configPath: string, between: (read: RemoteConfigState) => Promise<void>): { readConfig: () => Promise<RemoteConfigState>; reads: () => number } {
    let reads = 0;
    return {
      readConfig: async () => {
        reads += 1;
        const read = await readRemoteConfigState(configPath, () => undefined);
        await between(read);
        return read;
      },
      reads: () => reads,
    };
  }
  const shownAsEmpty = (snapshot: RemoteSnapshot | null | undefined): boolean => snapshot !== null && snapshot !== undefined && snapshot.configUnreadable !== true && snapshot.workspaces.length === 0;
  async function until(condition: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 400 && !condition(); i += 1) await sleep(10);
    assert.ok(condition(), what);
  }
  /**
   * 退订（照常的轮询随之停下）、等还在飞的那一轮落定：之后测试叫的 sync() 一定是它自己开的那一轮，读几次只算这一轮的。
   * 不这样，sync() 会接上订阅者的定时器刚开的那一轮（它在测试数「之前」就读过了）
   */
  async function quiet(service: RemoteService, sub: ReturnType<typeof makeSubscriber>): Promise<void> {
    service.unsubscribe(sub.key);
    await service.sync();
    assert.equal(service.subscriberCount, 0);
  }

  test("修好正好落在读完、用它之前：这一轮照读到的坏的那份说（带标记、接着轮询），不推一份不带标记的空名单；第一次、第二次都这样；照常的下一轮换回真内容", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-remote-one-read-"));
    const configPath = join(dir, "remote.json");
    await writeFile(configPath, "{ 写坏了");
    let repairNext = true;
    const paused = pausedReads(configPath, async (read) => {
      if (!repairNext || read.state !== "damaged") return;
      repairNext = false;
      await saveRemoteConfig(configPath, CONFIG);
    });
    const service = new RemoteService({ configPath, exec: makeExec({ title: "会话" }).exec, intervalMs: 25, heartbeatMs: 60_000, readConfig: paused.readConfig });
    const sub = makeSubscriber();
    try {
      for (const round of ["first", "second"]) {
        const before = paused.reads();
        const synced = await service.sync();
        assert.equal(paused.reads() - before, 1, `${round}: one sync reads remote.json once`);
        assert.equal(synced?.configUnreadable, true, `${round}: the read that the sync used was the damaged one (${JSON.stringify(synced)})`);
        assert.deepEqual(synced?.workspaces, []);
        service.subscribe(sub.key, sub.sink);
        await until(() => sub.pushed.at(-1)?.configUnreadable !== true && sub.pushed.at(-1)?.workspaces.length === 1, `${round}: the next ordinary round shows the repaired contents`);
        assert.ok(!sub.pushed.some(shownAsEmpty), `${round}: never an empty list without the line (${JSON.stringify(sub.pushed)})`);
        assert.equal((await service.list())?.workspaces.length, 1, `${round}: list() after the repair`);
        await quiet(service, sub);
        await writeFile(configPath, "{ 又写坏了");
        repairNext = true;
      }
    } finally {
      service.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("点开（list）那一次读到坏的、正好修好：不拿坏的那份当空名单，跟着同步的那一次读到的是修好的真内容；第一次、第二次都这样", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-remote-one-read-"));
    const configPath = join(dir, "remote.json");
    await writeFile(configPath, "{ 写坏了");
    let repairNext = true;
    const paused = pausedReads(configPath, async (read) => {
      if (!repairNext || read.state !== "damaged") return;
      repairNext = false;
      await saveRemoteConfig(configPath, CONFIG);
    });
    const service = new RemoteService({ configPath, exec: makeExec({ title: "会话" }).exec, intervalMs: 60_000, heartbeatMs: 60_000, readConfig: paused.readConfig });
    try {
      for (const round of ["first", "second"]) {
        const listed = await service.list();
        assert.equal(repairNext, false, `${round}: the repair landed in the pause`);
        assert.ok(!shownAsEmpty(listed), `${round}: not an empty list without the line (${JSON.stringify(listed)})`);
        assert.equal(listed?.workspaces.length, 1, `${round}: the contents of the repaired file`);
        assert.equal((await service.list())?.workspaces.length, 1, `${round}: and the next list() too`);
        await writeFile(configPath, "{ 又写坏了");
        repairNext = true;
      }
    } finally {
      service.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("反过来：读完正好写坏，这一轮照读到的好的那份说（真内容、不带标记）；照常的下一轮读到坏的才带标记", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-remote-one-read-"));
    const configPath = join(dir, "remote.json");
    await saveRemoteConfig(configPath, CONFIG);
    let spoilNext = false;
    const paused = pausedReads(configPath, async (read) => {
      if (!spoilNext || read.state !== "ok") return;
      spoilNext = false;
      await writeFile(configPath, "{ 写坏了");
    });
    const service = new RemoteService({ configPath, exec: makeExec({ title: "会话" }).exec, intervalMs: 25, heartbeatMs: 60_000, readConfig: paused.readConfig });
    const sub = makeSubscriber();
    try {
      for (const round of ["first", "second"]) {
        spoilNext = true;
        const before = paused.reads();
        const synced = await service.sync();
        assert.equal(paused.reads() - before, 1, `${round}: one sync reads remote.json once`);
        assert.equal(synced?.configUnreadable, undefined, `${round}: the sync used the good read`);
        assert.equal(synced?.workspaces.length, 1);
        service.subscribe(sub.key, sub.sink);
        await until(() => sub.pushed.at(-1)?.configUnreadable === true, `${round}: the next ordinary round reads the damaged file and says so`);
        await saveRemoteConfig(configPath, CONFIG);
        await until(() => sub.pushed.at(-1)?.configUnreadable !== true && sub.pushed.at(-1)?.workspaces.length === 1, `${round}: repaired`);
        await quiet(service, sub);
      }
    } finally {
      service.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("运行中 remote.json 才坏：没有计时器在看，人点开那几处（list）时本机重读一次", () => {
  for (const [label, before] of [
    ["启动时读得出、一台电脑都没有", "fine"],
    ["启动时不在", "missing"],
  ] as const) {
    test(`${label} → 运行中写坏：没人点就不推；点开（list）→ 推一份带标记的；修好 → 照常的下一轮去掉，不用重启`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "orbita-remote-unreadable-"));
      const configPath = join(dir, "remote.json");
      if (before === "fine") await saveRemoteConfig(configPath, { hosts: [], links: [] });
      const warned = mock.method(console, "warn", () => undefined);
      const service = new RemoteService({ configPath, exec: makeExec({ title: "会话" }).exec, intervalMs: 25, heartbeatMs: 60_000 });
      const sub = makeSubscriber();
      try {
        service.subscribe(sub.key, sub.sink);
        await sleep(80);
        assert.equal(sub.pushed.at(-1)?.configUnreadable, undefined);
        await writeFile(configPath, "{ 写坏了");
        await sleep(150);
        assert.equal(sub.pushed.at(-1)?.configUnreadable, undefined, "没有计时器在看：没人点就不知道");
        assert.equal((await service.list())?.configUnreadable, true, "点开：本机重读一次");
        assert.equal(sub.pushed.at(-1)?.configUnreadable, true, "推给了页面");
        const pushes = sub.pushed.length;
        assert.equal((await service.list())?.configUnreadable, true);
        assert.equal(sub.pushed.length >= pushes, true);
        await saveRemoteConfig(configPath, CONFIG);
        await sleep(150);
        assert.equal(sub.pushed.at(-1)?.configUnreadable, undefined, "修好：读不出来期间照常轮询，下一轮就去掉");
        assert.equal(sub.pushed.at(-1)?.workspaces.length, 1);
      } finally {
        service.stop();
        warned.mock.restore();
      }
    });
  }
});
