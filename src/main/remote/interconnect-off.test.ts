/**
 * 互联关着、电脑和团队都配着：这个应用不连任何一台、不按拍做任何互联的事——侧栏不读 remote.json、不轮询，
 * 团队不排同步、不读公钥、不广播，连互联电脑的 ssh 一条都不发出去。开回来不用重启就照旧，再关又停。
 * 设置页点名要的（「立即同步」回的团队名单、停止共享）照读盘上记着的那份，只是不连、不写；关着不按拍读见 interconnect-off-reads.test.ts。
 * 时间压短：侧栏 20 ms 一拍，团队首轮 20 ms、之后 30 ms 一拍；看会话 20 ms 一轮；交接看守 20 ms 一问；上传退避 20–40 ms。
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRemoteConfig, serializeRemoteConfig, type RemoteHostConfig } from "./config.ts";
import { createInterconnectSwitch, gateExecutor, gateStreamer, type InterconnectSwitchControl } from "./interconnect-switch.ts";
import { HandoffWatcher } from "../handoff/watcher.ts";
import { SessionStore } from "../session/store.ts";
import type { RemoteSessionRef, RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { RemoteChatService } from "./chat-service.ts";
import { MirrorService } from "./mirror.ts";
import { NO_NOTES } from "./notes.ts";
import { RemoteService } from "./service.ts";
import type { SshExecutor, SshStreamExit, SshStreamer } from "./ssh-exec.ts";
import { TeamService } from "./team-service.ts";
import { localTeamRecord, serializeTeamStore, stamp } from "./team-store.ts";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const HOST: RemoteHostConfig = { id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: null };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(ok: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** 关了之后等在飞的都回来：计数连着 150 ms 不变 */
async function quiet<T>(counts: () => T): Promise<T> {
  let last = JSON.stringify(counts());
  for (let i = 0; i < 60; i += 1) {
    await sleep(150);
    const now = JSON.stringify(counts());
    if (now === last) return counts();
    last = now;
  }
  return assert.fail("counts never settled after switching off");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function configured(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-interconnect-off-"));
  dirs.push(dir);
  const path = join(dir, "remote.json");
  await writeFile(path, serializeRemoteConfig({ hosts: [HOST], links: [] }));
  return path;
}

/** 数连接：每一次 ssh 都记一笔，回「连不上」 */
function counted(): { exec: SshExecutor; connections: () => number } {
  let connections = 0;
  const exec: SshExecutor = () => {
    connections += 1;
    return Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null });
  };
  return { exec, connections: () => connections };
}

function rig(path: string, interconnect: InterconnectSwitchControl) {
  // 不过 ssh 的开关：这里数的是服务自己有没有去连
  const ssh = counted();
  const exec = ssh.exec;
  let reads = 0;
  let pushes = 0;
  const sidebar = new RemoteService({
    configPath: path,
    exec,
    intervalMs: 20,
    interconnect,
    loadConfig: () => {
      reads += 1;
      return loadRemoteConfig(path, () => undefined);
    },
  });
  sidebar.subscribe({}, () => {
    pushes += 1;
  });
  let keyReads = 0;
  let broadcasts = 0;
  const team = new TeamService({
    configPath: path,
    exec,
    storePath: null,
    interconnect,
    localKeys: () => {
      keyReads += 1;
      return Promise.resolve([]);
    },
    onChanged: () => {
      broadcasts += 1;
    },
  });
  const stopTeam = team.startSchedule(20, 30);
  const counts = () => ({ connections: ssh.connections(), reads, pushes, keyReads, broadcasts });
  const stop = async (): Promise<void> => {
    sidebar.stop();
    await stopTeam();
  };
  return { sidebar, team, counts, stop };
}

describe("互联关着、配了电脑：零连接、侧栏零读、零广播", () => {
  test("启动就关着：几十拍里侧栏不读 remote.json、不推，团队不读公钥、不广播，一条 ssh 都没有；设置页要的同步也是", async () => {
    const interconnect = createInterconnectSwitch(false);
    const { sidebar, team, counts, stop } = rig(await configured(), interconnect);
    try {
      await sleep(400);
      assert.equal((await team.sync()).ok, true);
      await sidebar.sync();
      await sidebar.list();
      await sidebar.retry({ host: HOST.name, dir: "/srv/game" });
      assert.deepEqual(counts(), { connections: 0, reads: 0, pushes: 0, keyReads: 0, broadcasts: 0 });
    } finally {
      await stop();
    }
  });

  test("开回来（不重启）：侧栏按拍同步、团队首轮照排；再关：几十拍里一样也不再多", async () => {
    const interconnect = createInterconnectSwitch(false);
    const { counts, stop } = rig(await configured(), interconnect);
    try {
      await sleep(100);
      assert.equal(counts().connections, 0);
      interconnect.set(true);
      await waitFor(() => counts().reads >= 4, "侧栏开回来按拍读 remote.json");
      await waitFor(() => counts().keyReads >= 1, "团队开回来同步");
      await waitFor(() => counts().connections >= 2, "开回来照旧连");
      interconnect.set(false);
      const settled = await quiet(counts);
      await sleep(400);
      assert.deepEqual(counts(), settled);
    } finally {
      await stop();
    }
  });
});

describe("同步到一半关了：不留下定时器", () => {
  test("侧栏：读 remote.json 时关了，读完不再开始按拍同步", async () => {
    const path = await configured();
    const interconnect = createInterconnectSwitch(true);
    const read = deferred();
    let reading = false;
    const sidebar = new RemoteService({
      configPath: path,
      exec: counted().exec,
      intervalMs: 20,
      interconnect,
      loadConfig: async () => {
        reading = true;
        await read.promise;
        return loadRemoteConfig(path, () => undefined);
      },
    });
    let syncs = 0;
    const sync = sidebar.sync.bind(sidebar);
    sidebar.sync = () => {
      syncs += 1;
      return sync();
    };
    sidebar.subscribe({}, () => undefined);
    await waitFor(() => reading, "sidebar reading remote.json");
    interconnect.set(false);
    read.resolve();
    await sleep(300);
    assert.equal(syncs, 1);
    sidebar.stop();
  });

  test("侧栏：连到一半关了，这一轮被挡下的「连不上」不算数：不推、不报连不上（不去换线路）", async () => {
    const path = await configured();
    const interconnect = createInterconnectSwitch(true);
    const slow = counted();
    const reply = deferred();
    let unreachable = 0;
    const sidebar = new RemoteService({
      configPath: path,
      exec: async (request) => {
        const result = slow.exec(request);
        await reply.promise;
        return result;
      },
      intervalMs: 1000,
      interconnect,
      onHostUnreachable: () => {
        unreachable += 1;
      },
    });
    const pushed: unknown[] = [];
    sidebar.subscribe({}, (snapshot) => pushed.push(snapshot));
    await waitFor(() => slow.connections() >= 1, "那一轮连出去");
    interconnect.set(false);
    reply.resolve();
    await sleep(300);
    assert.deepEqual(pushed, []);
    assert.equal(unreachable, 0);
    sidebar.stop();
  });

  test("团队：排期时正读着配置就关了，读完不排", async () => {
    const interconnect = createInterconnectSwitch(true);
    const team = new TeamService({ configPath: await configured(), exec: counted().exec, storePath: null, interconnect, localKeys: () => Promise.resolve([]) });
    let syncs = 0;
    const sync = team.sync.bind(team);
    team.sync = (teamId) => {
      syncs += 1;
      return sync(teamId);
    };
    const stop = team.startSchedule(20, 30);
    interconnect.set(false);
    await sleep(300);
    assert.equal(syncs, 0);
    await stop();
  });
});

describe("连互联电脑的 ssh 过开关", () => {
  test("关着：命令与长连接都不发出去，回一个没跑起来的结果；开着照常", async () => {
    const interconnect = createInterconnectSwitch(false);
    const ssh = counted();
    const exec = gateExecutor(interconnect, ssh.exec);
    let streams = 0;
    const inner: SshStreamer = () => {
      streams += 1;
      return { kill: () => undefined };
    };
    const streamer = gateStreamer(interconnect, inner);
    const refused = await exec({ target: "dev@gpubox", command: "true", timeoutMs: 1000 });
    assert.equal(refused.code, null);
    assert.notEqual(refused.spawnError, null);
    const exits: SshStreamExit[] = [];
    streamer({ target: "dev@gpubox", command: "tail -f x", onLine: () => undefined, onExit: (exit) => exits.push(exit) }).kill();
    await sleep(0);
    assert.equal(exits.length, 1);
    assert.notEqual(exits[0]?.spawnError, null);
    assert.equal(ssh.connections() + streams, 0);
    interconnect.set(true);
    await exec({ target: "dev@gpubox", command: "true", timeoutMs: 1000 });
    streamer({ target: "dev@gpubox", command: "tail -f x", onLine: () => undefined, onExit: () => undefined });
    assert.equal(ssh.connections() + streams, 2);
  });
});

const ME = "ab".repeat(16);
const WRITER = "pc-0123456789ab";
const COMPUTER = "pc-ba9876543210";
const SHARED_WS = "0a0a0a0a-0000-4000-8000-000000000001";
const UNSHARING_WS = "0a0a0a0a-0000-4000-8000-000000000002";
const CLOUD_WS = "ws-0123456789ab";
const CLOUD_DIR = "/srv/game";

/** 电脑、团队（带一份没用过的邀请）、一个共享着的工作区、一个等着删副本的停止共享，全都配上 */
async function everything(): Promise<{ dir: string; configPath: string; teamsPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-interconnect-all-"));
  dirs.push(dir);
  const configPath = join(dir, "remote.json");
  const link = { computerId: HOST.id, cloudWorkspaceId: CLOUD_WS, cloudWorkspaceName: "game", ownerId: ME, linkedAt: 1 };
  await writeFile(
    configPath,
    serializeRemoteConfig({
      hosts: [{ ...HOST, me: { id: ME, name: "Alex" } }],
      links: [
        { ...link, linkId: "lk-0000000000000001", localWorkspaceId: SHARED_WS, pendingUnlink: false },
        { ...link, linkId: "lk-0000000000000002", localWorkspaceId: UNSHARING_WS, pendingUnlink: true },
      ],
    }),
  );
  const record = localTeamRecord({ name: "实验室", me: { id: ME, name: "Alex" }, keys: [], writer: WRITER, now: 1, id: "tm-0123456789abcdef" });
  record["computers"] = [{ id: COMPUTER, name: stamp("gpubox", WRITER, 5, 1), addresses: stamp([HOST.ssh], WRITER, 6, 1) }];
  const teamsPath = join(dir, "remote-teams.json");
  await writeFile(
    teamsPath,
    serializeTeamStore({
      teams: [{ record, me: ME, hosts: { [COMPUTER]: HOST.id }, seenAt: 1, writer: WRITER, invites: [{ id: "cd".repeat(16), expiresAt: Date.now() + 3_600_000, at: {} }] }],
    }),
  );
  await mkdir(join(dir, "sessions"), { recursive: true });
  return { dir, configPath, teamsPath };
}

function countedStreamer(): { streamer: SshStreamer; streams: () => number } {
  let streams = 0;
  const streamer: SshStreamer = () => {
    streams += 1;
    return { kill: () => undefined };
  };
  return { streamer, streams: () => streams };
}

describe("全都配着（电脑、团队、共享工作区、等着删的停止共享、在跑的交接、开着的互联会话）：关着时一样也不动", () => {
  test("关着几十拍：侧栏、团队、上传、看会话、交接看守都不连、不按拍读、不推；开回来各自接着做；再关又全停", async () => {
    const { dir, configPath, teamsPath } = await everything();
    const interconnect = createInterconnectSwitch(false);
    const teamsBefore = await readFile(teamsPath, "utf8");
    const configBefore = await readFile(configPath, "utf8");

    const sidebarSsh = counted();
    let sidebarReads = 0;
    let sidebarPushes = 0;
    const sidebar = new RemoteService({
      configPath,
      exec: sidebarSsh.exec,
      intervalMs: 20,
      interconnect,
      loadConfig: () => {
        sidebarReads += 1;
        return loadRemoteConfig(configPath, () => undefined);
      },
    });
    sidebar.subscribe({}, () => {
      sidebarPushes += 1;
    });

    const teamSsh = counted();
    let keyReads = 0;
    let teamBroadcasts = 0;
    const team = new TeamService({
      configPath,
      exec: teamSsh.exec,
      storePath: teamsPath,
      interconnect,
      localKeys: () => {
        keyReads += 1;
        return Promise.resolve([]);
      },
      onChanged: () => {
        teamBroadcasts += 1;
      },
    });
    const stopTeam = team.startSchedule(20, 30);

    const mirrorSsh = counted();
    let mirrorPushes = 0;
    const mirror = new MirrorService({
      configPath,
      sessions: new SessionStore(join(dir, "sessions")),
      hasLocalWorkspace: (id) => Promise.resolve(id === SHARED_WS || id === UNSHARING_WS),
      clientVersion: "0.0.0-test",
      exec: mirrorSsh.exec,
      interconnect,
      tuning: { debounceMs: 10, maxDelayMs: 20, heartbeatMs: 600_000, backoffMs: [20, 40], reconcileMs: 3_600_000 },
      onChange: () => {
        mirrorPushes += 1;
      },
    });
    await mirror.start();

    const chatSsh = counted();
    const chatStreams = countedStreamer();
    let chatReads = 0;
    const snapshot: RemoteSnapshot = {
      workspaces: [{ id: CLOUD_WS, host: HOST.name, dir: CLOUD_DIR, name: "game", me: ME, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
    };
    const chat = new RemoteChatService({
      exec: chatSsh.exec,
      streamer: chatStreams.streamer,
      intervalMs: 20,
      interconnect,
      loadConfig: () => {
        chatReads += 1;
        return loadRemoteConfig(configPath, () => undefined);
      },
      getSnapshot: () => snapshot,
      requestSidebarSync: () => undefined,
      cache: null,
    });
    const ref: RemoteSessionRef = { host: HOST.name, dir: CLOUD_DIR, sessionId: "11111111-2222-4333-8444-555555555555" };
    const view = {};
    const shown: string[] = [];

    let handoffChecks = 0;
    const handoff = new HandoffWatcher(
      {
        checkAll: () => {
          handoffChecks += 1;
          return Promise.resolve(true);
        },
      },
      { set: (run) => setTimeout(run, 20), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
      interconnect,
    );

    const counts = () => ({
      sidebar: { connections: sidebarSsh.connections(), reads: sidebarReads, pushes: sidebarPushes },
      team: { connections: teamSsh.connections(), keyReads, broadcasts: teamBroadcasts },
      mirror: { connections: mirrorSsh.connections(), pushes: mirrorPushes },
      chat: { connections: chatSsh.connections(), streams: chatStreams.streams(), reads: chatReads },
      handoff: { checks: handoffChecks },
    });
    const zero = counts();
    try {
      handoff.kick(true);
      handoff.ensure();
      await chat.watch(view, ref, (update) => shown.push(update.result.ok ? "ok" : update.result.failure));
      await sleep(400);
      assert.equal((await team.sync()).ok, true);
      await sidebar.sync();
      assert.equal(await mirror.settlePendingUnlinks(HOST.id, 1000), 1);
      assert.deepEqual(counts(), zero, "关着：一样也没动");
      assert.equal(await readFile(teamsPath, "utf8"), teamsBefore, "团队的账（含邀请）关着时不动");
      assert.equal(await readFile(configPath, "utf8"), configBefore, "关联、等着删的停止共享都记着");
      assert.deepEqual(shown, ["offline"], "开着的互联会话只被告知一次连不上");

      interconnect.set(true);
      await waitFor(() => counts().sidebar.connections >= 2, "侧栏开回来按拍连");
      await waitFor(() => counts().team.connections >= 1, "团队开回来同步");
      await waitFor(() => counts().mirror.connections >= 2, "上传开回来连（含等着删的那个）");
      await waitFor(() => counts().chat.connections >= 1 && chat.followState(ref) !== null, "开回来跟着那条会话");
      await waitFor(() => counts().handoff.checks >= 2, "交接看守开回来问");

      interconnect.set(false);
      assert.equal(chat.followState(ref), null, "关了：跟着会话的长连接收掉");
      const settled = await quiet(counts);
      await chat.watch(view, ref, () => undefined);
      handoff.kick(true);
      await sleep(400);
      assert.deepEqual(counts(), settled, "再关：几十拍里一样也不再多");
      const config = await loadRemoteConfig(configPath);
      assert.deepEqual(
        config?.links.map((link) => [link.localWorkspaceId, link.pendingUnlink]),
        [
          [SHARED_WS, false],
          [UNSHARING_WS, true],
        ],
        "连不上的那几次没删副本，也没丢关联",
      );
    } finally {
      handoff.stop();
      chat.stopAll();
      await mirror.stop();
      await stopTeam();
      sidebar.stop();
    }
  });
});
