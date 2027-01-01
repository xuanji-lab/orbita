/**
 * remote.json 在却打不开（别的程序独占、没权限）：界面能叫到的每一个读它、写它的地方都给同一个结论——
 * 读的回读得出来的那部分并带上「读不出来」，写的什么都不发、不写，回 config-damaged 或带标记的设置；谁都不把系统原话（EBUSY…）抛给界面。
 * EBUSY / EPERM / EACCES 在读那一刻注入（不靠哪个平台锁文件时报什么）；权限 000、位置上是一个目录是磁盘上真的这样。
 */
import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import fsp, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudSettings } from "../../shared/remote-setup.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { loadRemoteConfig, RemoteConfigDamaged, serializeRemoteConfig, type RemoteHostConfig } from "./config.ts";
import { RemoteChatService } from "./chat-service.ts";
import { NO_NOTES } from "./notes.ts";
import { RemoteService } from "./service.ts";
import { CloudSetupService } from "./setup-service.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";
import { TeamService } from "./team-service.ts";
import { NO_PERMISSION_BITS } from "../../shared/test-env.test-util.ts";
import { localTeamRecord, serializeTeamStore, stamp } from "./team-store.ts";

const ME = "ab".repeat(16);
const WRITER = "pc-0123456789ab";
const TEAM = "tm-0123456789abcdef";
const COMPUTER = "pc-000000000000";
const HOST: RemoteHostConfig = { id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } };
/** 前三个在读的那一刻注入（不靠平台怎么报）；后两个是磁盘上真的这样：权限 000、文件的位置上是一个目录（读时 EISDIR） */
const CODES = ["EBUSY", "EPERM", "EACCES", "mode 000", "directory in its place"] as const;
type Fault = (typeof CODES)[number];
const ERRNO_TEXT = /\bE[A-Z]{3,}\b|resource busy|operation not permitted|permission denied|illegal operation on a directory|\bat .+:\d+:\d+/i;

function probeReadDenial(): string | false {
  if (NO_PERMISSION_BITS !== false) return NO_PERMISSION_BITS;
  const dir = mkdtempSync(join(tmpdir(), "orbita-deny-probe-"));
  try {
    const file = join(dir, "f");
    writeFileSync(file, "x");
    chmodSync(file, 0o000);
    try {
      readFileSync(file);
      return "权限 000 的文件在这台机器上照样读得出（以 root 跑）";
    } catch {
      return false;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const NO_READ_DENIAL = probeReadDenial();
const skipOf = (fault: Fault): string | false => (fault === "mode 000" ? NO_READ_DENIAL : false);

/** 读 remote.json 时打不开；held 为 false 时照常读 */
function lockRead(configPath: string, fault: Fault): { set: (held: boolean) => void; restore: () => void } {
  if (fault === "mode 000" || fault === "directory in its place") {
    const kept = `${configPath}.kept`;
    let held = false;
    const set = (next: boolean): void => {
      if (next === held) return;
      held = next;
      if (fault === "mode 000") chmodSync(configPath, next ? 0o000 : 0o600);
      else if (next) {
        renameSync(configPath, kept);
        mkdirSync(configPath);
      } else {
        rmdirSync(configPath);
        renameSync(kept, configPath);
      }
    };
    set(true);
    return { set, restore: () => set(false) };
  }
  const code = fault;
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

interface World {
  dir: string;
  configPath: string;
  teamsPath: string;
  sent: () => number;
  exec: (request: SshExecRequest) => Promise<SshExecResult>;
  events: string[];
  setup: CloudSetupService;
  team: TeamService;
  service: RemoteService;
}

async function world(): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-config-unreadable-"));
  const configPath = join(dir, "remote.json");
  await writeFile(configPath, serializeRemoteConfig({ hosts: [HOST], links: [] }));
  const record = localTeamRecord({ name: "实验室", me: { id: ME, name: "Alex" }, keys: [], writer: WRITER, now: 1, id: TEAM });
  record["computers"] = [
    { id: COMPUTER, name: stamp(HOST.name, WRITER, 5, 1), addresses: stamp([HOST.ssh], WRITER, 6, 1), fingerprints: stamp([], WRITER, 7, 1) },
    { id: "pc-111111111111", name: stamp("labbox", WRITER, 8, 1), addresses: stamp(["dev@labbox"], WRITER, 9, 1), fingerprints: stamp([], WRITER, 10, 1) },
  ];
  const teamsPath = join(dir, "remote-teams.json");
  await writeFile(teamsPath, serializeTeamStore({ teams: [{ record, me: ME, hosts: { [COMPUTER]: HOST.id }, seenAt: 1, writer: WRITER, invites: [] }] }));
  let sent = 0;
  const exec = async (): Promise<SshExecResult> => {
    sent += 1;
    return { code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null };
  };
  const events: string[] = [];
  const setup = new CloudSetupService({
    configPath,
    exec,
    requestSidebarSync: () => events.push("sidebar-sync"),
    beforeComputerRemoved: async (id) => void events.push(`before-removed ${id}`),
    onComputerRemoved: (id) => events.push(`removed ${id}`),
    onComputerRenamed: (id) => events.push(`renamed ${id}`),
    onWorkspaceRemoved: (id) => events.push(`workspace-removed ${id}`),
  });
  const team = new TeamService({
    configPath,
    exec,
    storePath: teamsPath,
    localKeys: () => Promise.resolve([]),
    removeHost: async (id) => {
      if ((await setup.remove(id)).configUnreadable === true) throw new Error("refused");
    },
  });
  const service = new RemoteService({ configPath, exec, intervalMs: 60_000, heartbeatMs: 60_000 });
  return { dir, configPath, teamsPath, sent: () => sent, exec, events, setup, team, service };
}

async function within(code: Fault, run: (w: World, lock: ReturnType<typeof lockRead>) => Promise<void>): Promise<void> {
  const w = await world();
  const warned = mock.method(console, "warn", () => undefined);
  const lock = lockRead(w.configPath, code);
  try {
    await run(w, lock);
  } finally {
    w.service.stop();
    lock.restore();
    warned.mock.restore();
    await rm(w.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/** 不抛；回的东西里没有系统原话 */
async function answered<T>(call: () => Promise<T>, what: string): Promise<T> {
  let value: T;
  try {
    value = await call();
  } catch (error) {
    assert.fail(`${what} threw instead of answering: ${error instanceof Error ? error.message : String(error)}`);
  }
  assert.doesNotMatch(JSON.stringify(value) ?? "", ERRNO_TEXT, `${what}: no errno text or stack in what the renderer gets`);
  return value;
}

function flagged(settings: CloudSettings, what: string): void {
  assert.equal(settings.configUnreadable, true, `${what}: says remote.json can't be read (${JSON.stringify(settings)})`);
  assert.deepEqual(settings.computers, [], `${what}: nothing guessed from a file that could not be opened`);
}

const DRAFT = { name: "labbox", ssh: "dev@labbox", claudeConfigDir: null };

describe("删电脑：先查时读得出、真正写的那一刻打不开", () => {
  for (const code of CODES) {
    test(`${code}：回带标记的设置不抛，不叫「已删」，原件不动`, { skip: skipOf(code) }, async () => {
      await within(code, async (w, lock) => {
        lock.set(false);
        const before = await readFile(w.configPath, "utf8");
        const events: string[] = [];
        const setup = new CloudSetupService({
          configPath: w.configPath,
          exec: w.exec,
          requestSidebarSync: () => events.push("sidebar-sync"),
          beforeComputerRemoved: async (id) => {
            events.push(`before-removed ${id}`);
            lock.set(true);
          },
          onComputerRemoved: (id) => events.push(`removed ${id}`),
        });
        flagged(await answered(() => setup.remove(HOST.id), "remove"), "remove");
        assert.deepEqual(events, [`before-removed ${HOST.id}`]);
        lock.set(false);
        assert.equal(await readFile(w.configPath, "utf8"), before);
      });
    });
  }
});

describe("remote.json 在却打不开：设置页第一次打开、重试、第二次都说那一句，不抛原话；放开之后自己换回", () => {
  for (const code of CODES) {
    test(`${code}：setup.get 第一次、第二次带标记不抛；放开后不带标记、列出电脑`, { skip: skipOf(code) }, async () => {
      await within(code, async (w, lock) => {
        for (const call of ["first", "second"]) flagged(await answered(() => w.setup.get(), `get ${call}`), `get ${call}`);
        lock.set(false);
        const back = await answered(() => w.setup.get(), "get after release");
        assert.equal(back.configUnreadable, undefined);
        assert.deepEqual(back.computers.map((computer) => computer.id), [HOST.id]);
        assert.equal(w.sent(), 0);
      });
    });

    test(`${code}：加、改、删电脑第一次、第二次都不写、不发、不抛，回带标记的设置；删电脑连「删之前先收副本」都不走；放开后照常`, { skip: skipOf(code) }, async () => {
      await within(code, async (w, lock) => {
        lock.set(false);
        const before = await readFile(w.configPath, "utf8");
        lock.set(true);
        for (const call of ["first", "second"]) {
          flagged(await answered(() => w.setup.add(DRAFT), `add ${call}`), `add ${call}`);
          flagged(await answered(() => w.setup.update({ id: HOST.id, name: "renamed", ssh: HOST.ssh, claudeConfigDir: null }), `update ${call}`), `update ${call}`);
          flagged(await answered(() => w.setup.remove(HOST.id), `remove ${call}`), `remove ${call}`);
        }
        assert.equal(w.sent(), 0, "nothing was sent to any linked computer");
        assert.deepEqual(w.events, [], "no sidebar sync, no pending-unlink settle, no removal or rename side effects");
        lock.set(false);
        assert.equal(await readFile(w.configPath, "utf8"), before, "remote.json was never written");
        const removed = await w.setup.remove(HOST.id);
        assert.equal(removed.configUnreadable, undefined);
        assert.deepEqual(removed.computers, []);
        assert.deepEqual(w.events, [`before-removed ${HOST.id}`, "sidebar-sync", `removed ${HOST.id}`]);
      });
    });

    test(`${code}：改线路（setRoute、加线路、删线路）第一次、第二次都回 config-damaged，什么都没发`, { skip: skipOf(code) }, async () => {
      await within(code, async (w) => {
        for (const call of ["first", "second"]) {
          const route = await answered(() => w.setup.setRoute(HOST.id, { kind: "direct", address: "10.0.0.2" }), `setRoute ${call}`);
          assert.equal(route.ok ? null : route.failure, "config-damaged");
          const added = await answered(() => w.setup.lineAdd(HOST.id, { kind: "direct", address: "10.0.0.3" }), `lineAdd ${call}`);
          assert.equal(added.ok ? null : added.failure, "config-damaged");
          const removed = await answered(() => w.setup.lineRemove(HOST.id, "10.0.0.3"), `lineRemove ${call}`);
          assert.equal(removed.ok ? null : removed.failure, "config-damaged");
        }
        assert.equal(w.sent(), 0);
      });
    });

    test(`${code}：侧栏的「重试」与标已读第一次、第二次不抛，快照带标记`, { skip: skipOf(code) }, async () => {
      await within(code, async (w) => {
        for (const call of ["first", "second"]) {
          const retried = await answered(() => w.service.retry({ host: HOST.name, dir: "/home/dev/a" }), `retry ${call}`);
          assert.equal(retried?.configUnreadable, true, `retry ${call}`);
          await answered(() => w.service.markNotesSeen({ host: HOST.name, workspaceId: "ws-0123456789ab", noteIds: [] }), `markNotesSeen ${call}`);
        }
        assert.equal(w.sent(), 0);
      });
    });

    test(`${code}：团队：列出不抛；改名、移出电脑第一次、第二次回 config-damaged、什么都没发、团队账不动`, { skip: skipOf(code) }, async () => {
      await within(code, async (w) => {
        const teamsBefore = await readFile(w.teamsPath, "utf8");
        for (const call of ["first", "second"]) {
          const teams = await answered(() => w.team.list(), `team list ${call}`);
          assert.equal(teams.teams.length, 1);
          const renamed = await answered(() => w.team.rename(TEAM, "新名字"), `team rename ${call}`);
          assert.equal(renamed.ok ? null : renamed.failure, "config-damaged", JSON.stringify(renamed));
          const dropped = await answered(() => w.team.removeComputer(TEAM, COMPUTER), `team removeComputer ${call}`);
          assert.equal(dropped.ok ? null : dropped.failure, "config-damaged", JSON.stringify(dropped));
        }
        assert.equal(w.sent(), 0, "nothing was sent");
        assert.equal(await readFile(w.teamsPath, "utf8"), teamsBefore);
        assert.deepEqual(w.events, []);
      });
    });
  }
});

type Call<S> = (service: S, w: World) => Promise<unknown>;

/**
 * 新加的方法要先在这里归类：界面叫得到的给一个调用（锁着时不抛、不带原话），只在里面用的写进 INTERNAL。
 * 漏了归类这张表就红：读 remote.json 不经 readRemoteConfigView 的新入口在这里现形
 */
const SETUP_CALLS: Record<string, Call<CloudSetupService>> = {
  rosterPeople: (s) => s.rosterPeople(),
  get: (s) => s.get(),
  add: (s) => s.add(DRAFT),
  update: (s) => s.update({ id: HOST.id, name: "renamed", ssh: HOST.ssh, claudeConfigDir: null }),
  remove: (s) => s.remove(HOST.id),
  setName: (s) => s.setName({ computerId: HOST.id, name: "Alex" }),
  adopt: (s) => s.adopt({ computerId: HOST.id, personId: ME }),
  addNamed: (s) => s.addNamed({ draft: DRAFT, identity: { name: "Alex" } }),
  setMark: (s) => s.setMark({ computerId: HOST.id, personId: ME, mark: "manager", value: true }),
  removePerson: (s) => s.removePerson({ computerId: HOST.id, personId: "cd".repeat(16) }),
  cachedProbe: async (s) => s.cachedProbe(HOST.id),
  probe: (s) => s.probe({ id: HOST.id, automatic: true }),
  probeByName: (s) => s.probeByName(HOST.name),
  resolveLoginDir: (s) => s.resolveLoginDir(HOST),
  setRoute: (s) => s.setRoute(HOST.id, { kind: "direct", address: "10.0.0.2" }),
  lineAdd: (s) => s.lineAdd(HOST.id, { kind: "direct", address: "10.0.0.3" }),
  lineReport: (s) => s.lineReport(HOST.id, { kind: "direct", medianMs: null, lost: null } as Parameters<CloudSetupService["lineReport"]>[1]),
  lineRemove: (s) => s.lineRemove(HOST.id, "10.0.0.3"),
  hostKeyLines: (s) => s.hostKeyLines(HOST.id),
  computerOf: (s) => s.computerOf(HOST.id),
  authorizeKey: (s) => s.authorizeKey({ computerId: HOST.id, key: "ssh-ed25519 AAAA" }),
  inviteCreate: (s) => s.inviteCreate(HOST.id),
  inviteWithdraw: (s) => s.inviteWithdraw(HOST.id, "iv-0123456789abcdef"),
  hostFingerprints: (s) => s.hostFingerprints(HOST.id),
  relayKey: (s) => s.relayKey(HOST.id),
  relayTunnelInstall: (s) => s.relayTunnelInstall(HOST.id, { relay: { host: "relay.example", port: 22 }, relaySshPort: 22, sshdPort: 22 } as Parameters<CloudSetupService["relayTunnelInstall"]>[1]),
  relayLoopbackAuth: (s) => s.relayLoopbackAuth(HOST.id, 22),
  relayTunnelStatus: (s) => s.relayTunnelStatus(HOST.id),
  relayTunnelRemove: (s) => s.relayTunnelRemove(HOST.id),
  listDirs: (s) => s.listDirs({ computerId: HOST.id, path: "~" }),
  addWorkspace: (s) => s.addWorkspace({ computerId: HOST.id, dir: "/home/dev/a", name: "a" }),
  removeWorkspace: (s) => s.removeWorkspace({ host: HOST.name, dir: "/home/dev/a" }),
  attachDir: (s) => s.attachDir({ host: HOST.name, workspaceId: "ws-0123456789ab", dir: "/home/dev/b" }),
  detachDir: (s) => s.detachDir({ host: HOST.name, workspaceId: "ws-0123456789ab", dir: "/home/dev/b" }),
};
const SETUP_INTERNAL = new Set([
  "keysArg",
  "read",
  "config",
  "toSettings",
  "refused",
  "edited",
  "mutate",
  "rememberMe",
  "rosterChanged",
  "withInstalledAt",
  "probeKey",
  "probeTarget",
  "freshProbe",
  "lineEdit",
  "routeChanged",
  "invitesChanged",
  "relayCall",
  "hostById",
  "knownHost",
]);

const TEAM_CALLS: Record<string, Call<TeamService>> = {
  attach: async (s) => s.attach({}),
  list: (s) => s.list(),
  sync: (s) => s.sync(),
  create: (s) => s.create("另一个", "Alex"),
  rename: (s) => s.rename(TEAM, "新名字"),
  setRole: (s) => s.setRole(TEAM, ME, "member"),
  removeMember: (s) => s.removeMember(TEAM, "cd".repeat(16)),
  removeComputer: (s) => s.removeComputer(TEAM, COMPUTER),
  accountCheck: (s) => s.accountCheck(TEAM, DRAFT),
  addComputer: (s) => s.addComputer(TEAM, DRAFT),
  inviteCreate: (s) => s.inviteCreate(TEAM),
  inviteWithdraw: (s) => s.inviteWithdraw(TEAM, "iv-0123456789abcdef"),
  join: (s) => s.join(DRAFT, "Alex"),
  snapshot: (s) => s.snapshot(),
};
const TEAM_INTERNAL = new Set([
  "serial",
  "action",
  "read",
  "config",
  "keys",
  "changed",
  "signal",
  "writeTeams",
  "writeConfig",
  "removeHost",
  "trustHost",
  "startSchedule",
  "interconnect",
  "unschedule",
  "reschedule",
  "note",
  "call",
  "stopIfOff",
  "syncTeamUnlessOff",
  "teamOf",
  "putTeam",
  "dropTeam",
  "mappedHosts",
  "syncAll",
  "migrate",
  "adopt",
  "syncTeam",
  "forgetTeam",
  "addMissingHosts",
  "edit",
  "writable",
  "joinInner",
]);

const SERVICE_CALLS: Record<string, Call<RemoteService>> = {
  list: (s) => s.list(),
  retry: (s) => s.retry({ host: HOST.name, dir: "/home/dev/a" }),
  markNotesSeen: (s) => s.markNotesSeen({ host: HOST.name, workspaceId: "ws-0123456789ab", noteIds: [] }),
  sync: (s) => s.sync(),
  syncSoon: (s) => s.syncSoon(),
};
const SERVICE_INTERNAL = new Set([
  "subscribe",
  "pace",
  "observe",
  "unsubscribe",
  "stop",
  "subscriberCount",
  "currentSnapshot",
  "lastSyncAt",
  "hostFailures",
  "noteTurn",
  "storedSnapshot",
  "remember",
  "broadcast",
  "doSync",
]);

function methodsOf(prototype: object): string[] {
  return Object.getOwnPropertyNames(prototype).filter((name) => name !== "constructor");
}

describe("守门：设置、团队、侧栏三个服务的每一个方法都归了类；界面叫得到的那些在 remote.json 打不开时都不抛、不带原话", () => {
  const tables: { name: string; prototype: object; calls: Record<string, unknown>; internal: ReadonlySet<string> }[] = [
    { name: "CloudSetupService", prototype: CloudSetupService.prototype, calls: SETUP_CALLS, internal: SETUP_INTERNAL },
    { name: "TeamService", prototype: TeamService.prototype, calls: TEAM_CALLS, internal: TEAM_INTERNAL },
    { name: "RemoteService", prototype: RemoteService.prototype, calls: SERVICE_CALLS, internal: SERVICE_INTERNAL },
  ];
  for (const table of tables) {
    test(`${table.name}：没有没归类的方法`, () => {
      const unlisted = methodsOf(table.prototype).filter((name) => !(name in table.calls) && !table.internal.has(name));
      assert.deepEqual(unlisted, [], `classify these in ${table.name}'s table: reachable from the renderer (give a call) or internal`);
      const stale = [...Object.keys(table.calls), ...table.internal].filter((name) => !methodsOf(table.prototype).includes(name));
      assert.deepEqual(stale, [], "names in the table that no longer exist");
    });
  }

  test("锁着时逐个叫：一个都不抛、回的里没有系统原话、一个请求都没发（第一次、第二次）", async () => {
    await within("EBUSY", async (w) => {
      for (const call of ["first", "second"]) {
        for (const [name, run] of Object.entries(SETUP_CALLS)) {
          await answered(() => run(w.setup, w), `setup.${name} ${call}`);
          assert.equal(w.sent(), 0, `setup.${name} ${call} sent nothing`);
        }
        for (const [name, run] of Object.entries(TEAM_CALLS)) {
          await answered(() => run(w.team, w), `team.${name} ${call}`);
          assert.equal(w.sent(), 0, `team.${name} ${call} sent nothing`);
        }
        for (const [name, run] of Object.entries(SERVICE_CALLS)) {
          await answered(() => run(w.service, w), `service.${name} ${call}`);
          assert.equal(w.sent(), 0, `service.${name} ${call} sent nothing`);
        }
      }
    });
  });
});

describe("发话：读出这台之后、找它的登录目录之前 remote.json 坏了（这一行只有这样才走得到）", () => {
  test("以读不出来拒（RemoteConfigDamaged），不回别的失败，一个请求都没发", async () => {
    const w = await world();
    try {
      const snapshot: RemoteSnapshot = {
        workspaces: [{ id: "ws-000000000001", host: HOST.name, dir: "/w", name: "w", me: ME, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
      };
      const damaged = `${JSON.stringify({ hosts: [{ id: 7 }], links: [] })}\n`;
      const chat = new RemoteChatService({
        exec: w.exec,
        loadConfig: () => loadRemoteConfig(w.configPath, () => undefined),
        getSnapshot: () => snapshot,
        requestSidebarSync: () => undefined,
        resolveLoginDir: async (host) => {
          await writeFile(w.configPath, damaged);
          return w.setup.resolveLoginDir(host);
        },
      });
      await assert.rejects(chat.send({ host: HOST.name, dir: "/w", sessionId: "aaaaaaaa-5555-4555-8555-aaaaaaaaaaaa", isNew: true, text: "hi" }), RemoteConfigDamaged);
      assert.equal(w.sent(), 0);
      assert.equal(await readFile(w.configPath, "utf8"), damaged);
    } finally {
      await rm(w.dir, { recursive: true, force: true });
    }
  });
});
