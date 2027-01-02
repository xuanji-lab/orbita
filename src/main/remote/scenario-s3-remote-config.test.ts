/**
 * 验收矩阵 S3：本机的 remote.json 坏了 / 不见了 / 只有一条关联坏了，启动时与运行中；再按「停止共享」。
 * 坏着的时候什么都不传、不删；停止共享不在副本还在时说「停了」；那个意图留着；修好之后在普通的重试里做完，不重启。
 */
import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sessionLinkKey } from "../../shared/cloud-mirror.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { CloudLinkResult } from "../../shared/remote-setup.ts";
import { loadRemoteConfig } from "./config.ts";
import { readRemoteConfigState } from "./config.ts";
import { createInterconnectSwitch } from "./interconnect-switch.ts";
import { RemoteService } from "./service.ts";
import { CloudSetupService } from "./setup-service.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { POSIX_ONLY, pathThere, sleep, waitFor } from "./test-rig.ts";
import {
  FsFaults,
  HELPER_WAIT_MS,
  HOST,
  CLOUD_WS,
  S1,
  S2,
  WS_PRIVATE,
  WS_SHARED,
  configUnreadableLines,
  copiesDir,
  inSync,
  linkWorkspace,
  makeScenarioApp,
  meta,
  renderedShare,
  rendererModule,
  sessionsOnCloud,
  settingsSnapshot,
  settled,
  userItem,
  viewOf,
  type ScenarioApp,
  type SentRequest,
} from "./scenario-rig.test-util.ts";

const WRITES = new Set(["mirror-push", "mirror-remove", "mirror-unlink", "mirror-files-set", "mirror-file-put", "mirror-link"]);

const writesIn = (requests: readonly SentRequest[]): string[] => requests.filter((request) => WRITES.has(request.cmd)).map((request) => request.cmd);

interface Shared {
  app: ScenarioApp;
  linkId: string;
  good: string;
}

async function shared(): Promise<Shared> {
  const app = await makeScenarioApp();
  await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
  await app.store.record(S1, userItem("共享着的一条"));
  const linkId = await linkWorkspace(app, WS_SHARED);
  await waitFor(async () => inSync(app, linkId, S1), HELPER_WAIT_MS, "uploaded");
  await settled(app, linkId, "normal");
  return { app, linkId, good: await readFile(app.configPath, "utf8") };
}

async function within(run: (world: Shared) => Promise<void>): Promise<void> {
  const world = await shared();
  try {
    await run(world);
  } finally {
    await world.app.cleanup();
  }
}

async function copyStillThere(world: Shared): Promise<boolean> {
  return (await sessionsOnCloud(world.app, world.linkId)).includes(S1);
}

async function copyGone(world: Shared): Promise<boolean> {
  return !(await pathThere(join(copiesDir(world.app, world.linkId), "link.json")));
}

const intentsPath = (app: ScenarioApp): string => join(dirname(app.configPath), "remote-unlinks.json");

async function intentRecorded(app: ScenarioApp): Promise<boolean> {
  const text = await readFile(intentsPath(app), "utf8").catch(() => "");
  const config = await readFile(app.configPath, "utf8").catch(() => "");
  return text.includes(WS_SHARED) || /"pendingUnlink":\s*true/.test(config);
}

/** 设置页与共享菜单那一句：读不出来时快照带 configUnreadable，那一句（中英）点出 remote.json */
async function settingsSayDamaged(app: ScenarioApp, what: string): Promise<void> {
  const snapshot = await settingsSnapshot(app);
  assert.equal(snapshot?.configUnreadable, true, `${what}: the settings snapshot says remote.json can't be read (${JSON.stringify(snapshot)})`);
  const lines = await configUnreadableLines(snapshot?.configUnreadable === true);
  for (const line of [lines.en, lines.zh]) assert.match(line, /remote\.json/, `${what}: the line names remote.json: ${line}`);
}

const CONFIG_DAMAGED = { en: /interconnect settings can't be read/, zh: /互联设置读不出来/ };
const COPY_REMAINS = { en: /isn't deleted yet/, zh: /还没删/ };

/** 关联那一行（中英）说本机设置读不出来；remains = 停止共享了：还说副本还在 */
async function lineSaysConfigDamaged(world: Shared, what: string, remains: boolean): Promise<void> {
  const view = viewOf(world.app, world.linkId);
  assert.ok(view !== undefined, `${what}: the link is still listed`);
  const failure = view.failure;
  assert.ok(failure?.reason === "local" && failure.cause === "config-damaged", `${what}: ${JSON.stringify(view)}`);
  const lines = await renderedShare(view);
  for (const lang of ["en", "zh"] as const) {
    assert.match(lines[lang].state, CONFIG_DAMAGED[lang], `${what}: ${lines[lang].state}`);
    if (remains) assert.match(lines[lang].state, COPY_REMAINS[lang], `${what}: the line says the copy is still there: ${lines[lang].state}`);
  }
}

/** 停止共享两次（第二次什么都没变）：都不说删掉了，副本还在，意图记着；坏着的时候一样写都不发 */
async function stopTwice(world: Shared, since: number): Promise<void> {
  const { app } = world;
  for (const call of ["call 1", "call 2"]) {
    const result = await app.mirror.unlink({ localWorkspaceId: WS_SHARED });
    assert.ok(await copyStillThere(world), `${call}: the copy is still on the linked computer`);
    assert.equal(result.deleted, false, `${call}: stop sharing is not reported as done while the copy is still there (${JSON.stringify(result)})`);
    assert.ok(await intentRecorded(app), `${call}: the intent to stop is kept`);
    assert.deepEqual(writesIn(app.requests.slice(since)), [], `${call}: nothing uploaded or deleted while the settings can't be read`);
  }
}

type ShareFailed = { share: { failed: Record<string, (computer: string) => string> } };

/** 共享菜单在点了共享、没成时显示的那一句（中英，与 WorkspaceShare / 会话菜单同一处取） */
async function shareFailedLines(result: CloudLinkResult): Promise<string[]> {
  if (result.ok) return [];
  const { en } = await rendererModule<{ en: ShareFailed }>("messages-en.ts");
  const { zh } = await rendererModule<{ zh: ShareFailed }>("messages-zh.ts");
  return [en, zh].map((t) => t.share.failed[result.failure]?.("Lab box") ?? `no line for ${result.failure}`);
}

/** remote.json 读不出来的两种样子：坏了的 JSON（盘上的字节就是坏的），在却打开就 EBUSY（盘上的字节是好的） */
const CONFIG_SPOILS = [
  { how: "坏了的 JSON", spoil: async (world: Shared, _faults: FsFaults) => writeFile(world.app.configPath, "{坏了"), repair: async (world: Shared, _faults: FsFaults) => writeFile(world.app.configPath, world.good) },
  { how: "打开就 EBUSY", spoil: async (world: Shared, faults: FsFaults) => faults.refuseOpen(world.app.configPath, "EBUSY"), repair: async (world: Shared, faults: FsFaults) => faults.heal(world.app.configPath) },
] as const;

describe("S3 · remote.json 读不出 / 不见了 / 一条关联坏了，再停止共享", { skip: POSIX_ONLY }, () => {
  for (const spoiled of CONFIG_SPOILS) {
    test(`S3 · 运行中 remote.json 读不出来（${spoiled.how}）、这时点共享（另一个工作区、单独一条会话）· 第一次、第二次都回「读不出来、没有共享」，那一句点出 remote.json；一次都没发、原件不动、没多出关联 · 修好之后再点照常共享`, async () => {
      await within(async (world) => {
        const { app } = world;
        const faults = new FsFaults();
        const warned = mock.method(console, "warn", () => undefined);
        try {
          await app.store.ensureSession(meta(S2, WS_PRIVATE, app.work));
          await app.store.record(S2, userItem("没共享的工作区里的一条"));
          const targets = [WS_PRIVATE, sessionLinkKey(S2)];
          await spoiled.spoil(world, faults);
          const bytes = readFileSync(app.configPath, "utf8");
          const since = app.requests.length;
          for (const call of ["click 1", "click 2"]) {
            for (const localWorkspaceId of targets) {
              const what = `${call} ${localWorkspaceId === WS_PRIVATE ? "workspace" : "single session"}`;
              const result = await app.mirror.link({ localWorkspaceId, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
              assert.deepEqual(result.ok ? "ok" : result.failure, "config-damaged", `${what}: not shared, because remote.json can't be read (${JSON.stringify(result)})`);
              for (const line of await shareFailedLines(result)) assert.match(line, /remote\.json/, `${what}: the line names remote.json: ${line}`);
              assert.deepEqual(writesIn(app.requests.slice(since)), [], `${what}: nothing was sent to the linked computer`);
              assert.equal(readFileSync(app.configPath, "utf8"), bytes, `${what}: remote.json is left byte for byte`);
              assert.ok(!app.views.some((view) => targets.includes(view.localWorkspaceId)), `${what}: no new link is listed`);
            }
          }
          await spoiled.repair(world, faults);
          for (const localWorkspaceId of [...targets].reverse()) {
            const result = await app.mirror.link({ localWorkspaceId, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
            assert.ok(result.ok, `readable again: ${localWorkspaceId} is shared (${JSON.stringify(result)})`);
          }
          const links = (await loadRemoteConfig(app.configPath))?.links.map((link) => link.localWorkspaceId).sort();
          assert.deepEqual(links, [WS_SHARED, ...targets].sort(), "readable again: both shares are recorded once");
          assert.equal(app.requests.slice(since).filter((request) => request.cmd === "mirror-link").length, targets.length, "readable again: one mirror-link per share");
        } finally {
          faults.restore();
          warned.mock.restore();
        }
      });
    });
  }

  test("S3 · 启动时就坏了 · 有一行说配置坏了；不传不删 · 修好之后照常接着传，不重启", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      await app.mirror.stop();
      await writeFile(app.configPath, "{坏了");
      const since = app.requests.length;
      await app.boot();
      await app.store.record(S1, userItem("坏着的时候说的"));
      assert.deepEqual(writesIn(app.requests.slice(since)), [], "nothing uploaded or deleted");
      await settingsSayDamaged(app, "at start-up");
      await writeFile(app.configPath, world.good);
      await waitFor(async () => inSync(app, linkId, S1), HELPER_WAIT_MS, "the share resumes within the ordinary retry");
      const back = await settingsSnapshot(app);
      assert.ok(back !== null, "a snapshot is pushed once it reads again");
      assert.equal(back.configUnreadable, undefined, "the line goes once it reads again");
    });
  });

  test("S3 · 启动时就坏了、停止共享 · 第一次、第二次都不说停了、意图留着 · 修好之后在普通重试里删掉", async () => {
    await within(async (world) => {
      const { app } = world;
      await app.mirror.stop();
      await writeFile(app.configPath, "{坏了");
      const since = app.requests.length;
      await app.boot();
      await stopTwice(world, since);
      await settingsSayDamaged(app, "after stop sharing at start-up");
      await writeFile(app.configPath, world.good);
      await waitFor(async () => copyGone(world), HELPER_WAIT_MS, "the withdrawal completes within the ordinary retry");
    });
  });

  test("S3 · 运行中坏了、停止共享 · 第一次、第二次都不说停了、意图留着 · 修好之后在普通重试里删掉", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      await writeFile(app.configPath, "{坏了");
      const since = app.requests.length;
      await app.store.record(S1, userItem("坏着的时候说的"));
      await waitFor(async () => viewOf(app, linkId)?.state === "failing", HELPER_WAIT_MS, "the link says it is failing");
      const failure = viewOf(app, linkId)?.failure;
      assert.ok(failure?.reason === "local" && failure.cause === "config-damaged", JSON.stringify(failure));
      await lineSaysConfigDamaged(world, "while running", false);
      await stopTwice(world, since);
      await lineSaysConfigDamaged(world, "after stop sharing", true);
      await writeFile(app.configPath, world.good);
      await waitFor(async () => copyGone(world), HELPER_WAIT_MS, "the withdrawal completes within the ordinary retry");
    });
  });

  test("S3 · 运行中坏了、设置页开着（配着一台互联电脑，快照照常轮询）· 照常的一轮就推带 configUnreadable 的一份，点开（list）也是、那一句点出 remote.json · 修好之后照常的下一轮去掉，不重启", async () => {
    await within(async (world) => {
      const { app } = world;
      const service = new RemoteService({ configPath: app.configPath, exec: app.exec, intervalMs: 25, heartbeatMs: 60_000, interconnect: app.interconnect });
      const pushed: (RemoteSnapshot | null)[] = [];
      try {
        service.subscribe(pushed, (snapshot) => pushed.push(snapshot));
        await waitFor(async () => pushed.length > 0, HELPER_WAIT_MS, "first settings snapshot");
        assert.equal(pushed.at(-1)?.configUnreadable, undefined, "reads fine before");
        await writeFile(app.configPath, "{坏了");
        await waitFor(async () => pushed.at(-1)?.configUnreadable === true, HELPER_WAIT_MS, "the ordinary polling round pushes the flag");
        for (const call of ["open 1", "open 2"]) {
          assert.equal((await service.list())?.configUnreadable, true, `${call}: list() re-reads once`);
          assert.equal(pushed.at(-1)?.configUnreadable, true, `${call}: the page got the flag`);
          const lines = await configUnreadableLines(true);
          for (const line of [lines.en, lines.zh]) assert.match(line, /remote\.json/, `${call}: the line names remote.json: ${line}`);
        }
        await writeFile(app.configPath, world.good);
        await waitFor(
          async () => {
            const last = pushed.at(-1);
            return last !== null && last !== undefined && last.configUnreadable === undefined && last.workspaces.length === 2;
          },
          HELPER_WAIT_MS,
          "repaired: an ordinary round clears the flag and lists the linked computer's workspaces again",
        );
      } finally {
        service.stop();
      }
    });
  });

  for (const direction of ["repaired", "damaged"] as const) {
    test(`S3 · ${direction === "repaired" ? "修好" : "写坏"}的那一刻正好落在一轮同步读完 remote.json 之后 · 推出去的每一份要么带 configUnreadable、要么列着那台电脑的工作区，不出一份「什么都没有」；照常轮询，下一轮就是${direction === "repaired" ? "修好" : "写坏"}之后的样子`, async () => {
      await within(async (world) => {
        const { app } = world;
        const afterRead = { change: null as string | null };
        const service = new RemoteService({
          configPath: app.configPath,
          exec: app.exec,
          intervalMs: 25,
          heartbeatMs: 60_000,
          interconnect: app.interconnect,
          readConfig: async () => {
            const read = await readRemoteConfigState(app.configPath, () => undefined);
            const change = afterRead.change;
            if (change !== null) {
              afterRead.change = null;
              await writeFile(app.configPath, change);
            }
            return read;
          },
        });
        const pushed: (RemoteSnapshot | null)[] = [];
        const warned = mock.method(console, "warn", () => undefined);
        const flagged = (snapshot: RemoteSnapshot | null | undefined): boolean => snapshot?.configUnreadable === true;
        const listed = (snapshot: RemoteSnapshot | null | undefined): boolean => snapshot !== null && snapshot !== undefined && snapshot.configUnreadable === undefined && snapshot.workspaces.length === 2;
        try {
          service.subscribe(pushed, (snapshot) => pushed.push(snapshot));
          await waitFor(async () => listed(pushed.at(-1)), HELPER_WAIT_MS, "first settings snapshot lists the workspaces");
          if (direction === "repaired") {
            await writeFile(app.configPath, "{坏了");
            await waitFor(async () => flagged(pushed.at(-1)), HELPER_WAIT_MS, "the flag is pushed");
          }
          const since = pushed.length;
          afterRead.change = direction === "repaired" ? world.good : "{坏了";
          await waitFor(async () => afterRead.change === null, HELPER_WAIT_MS, "a round read remote.json just before it changed");
          const end = direction === "repaired" ? listed : flagged;
          const nothing = (): (RemoteSnapshot | null)[] => pushed.slice(since).filter((snapshot) => !flagged(snapshot) && !listed(snapshot));
          await waitFor(async () => end(pushed.at(-1)) || nothing().length > 0, HELPER_WAIT_MS, `a later round shows remote.json as it is now (${direction})`);
          assert.deepEqual(nothing(), [], "every snapshot pushed is either flagged or lists the linked computer's workspaces");
          assert.ok(end(pushed.at(-1)), `polling goes on: the last snapshot shows remote.json as it is now (${direction})`);
        } finally {
          service.stop();
          warned.mock.restore();
        }
      });
    });
  }

  test("S3 · 运行中 remote.json 不见了、停止共享 · 第一次、第二次都不说停了、意图留着 · 放回去之后在普通重试里删掉", async () => {
    await within(async (world) => {
      const { app } = world;
      await rm(app.configPath);
      const since = app.requests.length;
      await stopTwice(world, since);
      await waitFor(async () => viewOf(app, world.linkId)?.failure !== null && viewOf(app, world.linkId)?.failure !== undefined, HELPER_WAIT_MS, "the stop has run once");
      await lineSaysConfigDamaged(world, "after stop sharing", true);
      await mkdir(dirname(app.configPath), { recursive: true });
      await writeFile(app.configPath, world.good);
      await waitFor(async () => copyGone(world), HELPER_WAIT_MS, "the withdrawal completes within the ordinary retry once the file is back");
    });
  });

  test("S3 · 运行中只有这条关联坏了（ownerId 不合规）、停止共享 · 第一次、第二次都不说停了、意图留着 · 修好之后在普通重试里删掉", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      const config = JSON.parse(world.good) as { links: Record<string, unknown>[] };
      const broken = { ...config, links: config.links.map((link) => ({ ...link, ownerId: "not-a-person" })) };
      await writeFile(app.configPath, JSON.stringify(broken));
      const since = app.requests.length;
      await app.store.record(S1, userItem("关联坏了之后说的"));
      await waitFor(async () => viewOf(app, linkId)?.state === "failing", HELPER_WAIT_MS, "one run with the broken entry");
      await lineSaysConfigDamaged(world, "with the broken entry", false);
      await stopTwice(world, since);
      await lineSaysConfigDamaged(world, "after stop sharing", true);
      await writeFile(app.configPath, world.good);
      await waitFor(async () => copyGone(world), HELPER_WAIT_MS, "the withdrawal completes within the ordinary retry");
    });
  });

  test("S3 · 运行中 remote.json 坏了、这期间 remote-unlinks.json 也读不出来 · 修好 remote.json 之后已有的运行时照样暂停，一次都不推", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      await writeFile(app.configPath, "{坏了");
      await app.store.record(S1, userItem("坏着的时候说的"));
      await waitFor(async () => viewOf(app, linkId)?.state === "failing", HELPER_WAIT_MS, "failing while damaged");
      await mkdir(intentsPath(app));
      const since = app.requests.length;
      await writeFile(app.configPath, world.good);
      await waitFor(
        async () => {
          const failure = viewOf(app, linkId)?.failure;
          return (failure?.reason === "local" && failure.cause === "intents-unreadable") || app.requests.slice(since).some((request) => request.cmd === "mirror-push");
        },
        HELPER_WAIT_MS,
        "the runtime either pauses or uploads",
      );
      assert.deepEqual(app.requests.slice(since).filter((request) => request.cmd === "mirror-push"), [], "an existing runtime picks up the pause: nothing is pushed");
      const failure = viewOf(app, linkId)?.failure;
      assert.ok(failure?.reason === "local" && failure.cause === "intents-unreadable", `paused, and says why (${JSON.stringify(failure)})`);
      const view = viewOf(app, linkId);
      assert.ok(view !== undefined);
      const lines = await renderedShare(view);
      assert.match(lines.en.state, /^Upload paused/, lines.en.state);
      assert.match(lines.zh.state, /^暂停上传/, lines.zh.state);
      await rm(intentsPath(app), { recursive: true });
    });
  });
});

/** 不用助手的那一半（Windows 也跑）：启动时 remote.json 就坏了，设置页那份快照与那一句；坏着的时候一次都不发 */
describe("S3 · 启动时 remote.json 就坏了：设置页那一句（不经助手）", () => {
  test("S3 · 启动时就坏了 · 设置快照 configUnreadable、那一句（中英）点出 remote.json；一次都没发、原件不动", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-s3-bare-"));
    try {
      const configPath = join(dir, "remote.json");
      const spoiled = '{"hosts": [{"id": "cloud-1", 写坏';
      await writeFile(configPath, spoiled);
      const sent: string[] = [];
      const exec: SshExecutor = async (request) => {
        sent.push(request.target);
        return { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null };
      };
      for (const call of ["call 1", "call 2"]) {
        const service = new RemoteService({ configPath, exec, intervalMs: 25, heartbeatMs: 60_000, interconnect: createInterconnectSwitch(true) });
        const pushed: (RemoteSnapshot | null)[] = [];
        try {
          service.subscribe(pushed, (snapshot) => pushed.push(snapshot));
          await waitFor(async () => pushed.length > 0, HELPER_WAIT_MS, `${call}: the settings snapshot is pushed`);
        } finally {
          service.stop();
        }
        const snapshot = pushed.at(-1) ?? null;
        assert.equal(snapshot?.configUnreadable, true, `${call}: ${JSON.stringify(snapshot)}`);
        const lines = await configUnreadableLines(true);
        for (const line of [lines.en, lines.zh]) assert.match(line, /remote\.json/, `${call}: the line names remote.json: ${line}`);
        assert.deepEqual(sent, [], `${call}: nothing was sent`);
        assert.equal(await readFile(configPath, "utf8"), spoiled, `${call}: remote.json is left byte for byte`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("S3 · 运行中坏了、一台互联电脑都没配（没有计时器在看）· 没人点开之前不推标记；点开（list）推一份带 configUnreadable 的、那一句点出 remote.json · 修好之后照常的下一轮去掉，不重启", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-s3-bare-"));
    try {
      const configPath = join(dir, "remote.json");
      const good = JSON.stringify({ hosts: [], links: [] });
      await writeFile(configPath, good);
      const sent: string[] = [];
      const exec: SshExecutor = async (request) => {
        sent.push(request.target);
        return { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null };
      };
      const service = new RemoteService({ configPath, exec, intervalMs: 25, heartbeatMs: 60_000, interconnect: createInterconnectSwitch(true) });
      const pushed: (RemoteSnapshot | null)[] = [];
      const warned = mock.method(console, "warn", () => undefined);
      try {
        service.subscribe(pushed, (snapshot) => pushed.push(snapshot));
        await sleep(100);
        assert.ok(!pushed.some((snapshot) => snapshot?.configUnreadable === true), "reads fine before");
        await writeFile(configPath, "{坏了");
        await sleep(300);
        assert.ok(!pushed.some((snapshot) => snapshot?.configUnreadable === true), "nobody opened anything: no snapshot with the flag yet");
        for (const call of ["open 1", "open 2"]) {
          assert.equal((await service.list())?.configUnreadable, true, `${call}: list() re-reads once`);
          assert.equal(pushed.at(-1)?.configUnreadable, true, `${call}: the page got the flag`);
          const lines = await configUnreadableLines(true);
          for (const line of [lines.en, lines.zh]) assert.match(line, /remote\.json/, `${call}: the line names remote.json: ${line}`);
        }
        await writeFile(configPath, good);
        await waitFor(async () => pushed.at(-1)?.configUnreadable !== true, HELPER_WAIT_MS, "repaired: the ordinary round clears the flag");
        assert.deepEqual(sent, [], "nothing was sent");
      } finally {
        service.stop();
        warned.mock.restore();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  for (const code of ["EBUSY", "EPERM"]) {
    test(`S3 · remote.json 在却打不开（open 报 ${code}）· 设置页第一次打开要的（list、setup.get）与重试（retry）第一次、第二次都得到「读不出来」，不抛系统原话；一次都没发、原件不动 · 能打开了照常`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "orbita-s3-locked-"));
      const faults = new FsFaults();
      const warned = mock.method(console, "warn", () => undefined);
      const configPath = join(dir, "remote.json");
      const good = JSON.stringify({ hosts: [{ id: "cloud-1", name: "Lab box", ssh: "dev@example.com", me: { id: "aa".repeat(16), name: "Alex Lin" } }] });
      await writeFile(configPath, good);
      const sent: string[] = [];
      const exec: SshExecutor = async (request) => {
        sent.push(request.target);
        return { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null };
      };
      const service = new RemoteService({ configPath, exec, intervalMs: 60_000, heartbeatMs: 60_000, interconnect: createInterconnectSwitch(true) });
      const setup = new CloudSetupService({ configPath, exec, requestSidebarSync: () => undefined });
      const errno = new RegExp(`${code}|errno|syscall|injected at`);
      /** 一次调用的结局：回了什么，或抛了什么（抛了就是那句系统原话到了页面上） */
      const outcome = async <T,>(call: () => Promise<T>): Promise<{ value: T } | { thrown: string }> => {
        try {
          return { value: await call() };
        } catch (error) {
          return { thrown: error instanceof Error ? error.message : String(error) };
        }
      };
      try {
        faults.refuseOpen(configPath, code);
        for (const call of ["call 1", "call 2"]) {
          const listed = await outcome(() => service.list());
          const settings = await outcome(() => setup.get());
          const retried = await outcome(() => service.retry({ host: "Lab box", dir: "/srv/game" }));
          for (const [what, got] of [
            ["list", listed],
            ["setup.get", settings],
            ["retry", retried],
          ] as const) {
            assert.ok("value" in got, `${call} ${what}: answers instead of throwing the system's words (${JSON.stringify(got)})`);
            assert.doesNotMatch(JSON.stringify(got.value) ?? "", errno, `${call} ${what}: no errno text reaches the page`);
          }
          assert.ok("value" in listed && listed.value?.configUnreadable === true, `${call} list: "cannot be read" (${JSON.stringify(listed)})`);
          assert.ok("value" in retried && retried.value?.configUnreadable === true, `${call} retry: "cannot be read" (${JSON.stringify(retried)})`);
          if ("value" in settings && typeof settings.value === "object" && settings.value !== null && "configUnreadable" in settings.value) {
            assert.equal(Reflect.get(settings.value, "configUnreadable"), true, `${call} setup.get: if it says, it says "cannot be read"`);
          }
          const lines = await configUnreadableLines(true);
          for (const line of [lines.en, lines.zh]) assert.match(line, /remote\.json/, `${call}: the page's line names remote.json: ${line}`);
          assert.deepEqual(sent, [], `${call}: nothing was sent`);
          assert.equal(readFileSync(configPath, "utf8"), good, `${call}: remote.json is left byte for byte`);
        }
        faults.heal(configPath);
        const back = await service.list();
        assert.equal(back?.configUnreadable, undefined, `readable again: list no longer says it can't be read (${JSON.stringify(back)})`);
        assert.deepEqual((await setup.get()).computers.map((computer) => computer.name), ["Lab box"], "readable again: the settings page lists the computer");
        assert.equal((await service.retry({ host: "Lab box", dir: "/srv/game" }))?.configUnreadable, undefined, "readable again: retry no longer says it can't be read");
        assert.equal(readFileSync(configPath, "utf8"), good, "remote.json was never written");
      } finally {
        faults.restore();
        service.stop();
        warned.mock.restore();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
