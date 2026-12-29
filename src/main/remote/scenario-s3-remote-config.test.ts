/**
 * 验收矩阵 S3：本机的 remote.json 坏了 / 不见了 / 只有一条关联坏了，启动时与运行中；再按「停止共享」。
 * 坏着的时候什么都不传、不删；停止共享不在副本还在时说「停了」；那个意图留着；修好之后在普通的重试里做完，不重启。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  S1,
  WS_SHARED,
  copiesDir,
  inSync,
  linkWorkspace,
  makeScenarioApp,
  meta,
  sessionsOnCloud,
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
  await waitFor(async () => inSync(app, linkId, S1), 10_000, "uploaded");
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
  return readFile(join(copiesDir(world.app, world.linkId), "link.json"), "utf8").then(
    () => false,
    () => true,
  );
}

const intentsPath = (app: ScenarioApp): string => join(dirname(app.configPath), "remote-unlinks.json");

async function intentRecorded(app: ScenarioApp): Promise<boolean> {
  const text = await readFile(intentsPath(app), "utf8").catch(() => "");
  const config = await readFile(app.configPath, "utf8").catch(() => "");
  return text.includes(WS_SHARED) || /"pendingUnlink":\s*true/.test(config);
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

describe("S3 · remote.json 读不出 / 不见了 / 一条关联坏了，再停止共享", { skip: POSIX_ONLY }, () => {
  test("S3 · 启动时就坏了 · 有一行说配置坏了；不传不删 · 修好之后照常接着传，不重启", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      await app.mirror.stop();
      await writeFile(app.configPath, "{坏了");
      const since = app.requests.length;
      await app.boot();
      await app.store.record(S1, userItem("坏着的时候说的"));
      assert.deepEqual(writesIn(app.requests.slice(since)), [], "nothing uploaded or deleted");
      const line = JSON.stringify(await app.mirror.links());
      await writeFile(app.configPath, world.good);
      await waitFor(async () => inSync(app, linkId, S1), 10_000, "the share resumes within the ordinary retry");
      assert.match(line, /remote\.json|config-damaged/, "while it was damaged, a line said this computer's settings can't be read, also at start-up");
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
      const line = JSON.stringify(await app.mirror.links());
      await writeFile(app.configPath, world.good);
      await waitFor(async () => copyGone(world), 10_000, "the withdrawal completes within the ordinary retry");
      assert.match(line, /remote\.json|config-damaged|pending-unlink/, "while it was damaged, a line said what remains");
    });
  });

  test("S3 · 运行中坏了、停止共享 · 第一次、第二次都不说停了、意图留着 · 修好之后在普通重试里删掉", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      await writeFile(app.configPath, "{坏了");
      const since = app.requests.length;
      await app.store.record(S1, userItem("坏着的时候说的"));
      await waitFor(async () => viewOf(app, linkId)?.state === "failing", 10_000, "the link says it is failing");
      const failure = viewOf(app, linkId)?.failure;
      assert.ok(failure?.reason === "local" && failure.cause === "config-damaged", JSON.stringify(failure));
      await stopTwice(world, since);
      await writeFile(app.configPath, world.good);
      await waitFor(async () => copyGone(world), 10_000, "the withdrawal completes within the ordinary retry");
    });
  });

  test("S3 · 运行中 remote.json 不见了、停止共享 · 第一次、第二次都不说停了、意图留着 · 放回去之后在普通重试里删掉", async () => {
    await within(async (world) => {
      const { app } = world;
      await rm(app.configPath);
      const since = app.requests.length;
      await stopTwice(world, since);
      await mkdir(dirname(app.configPath), { recursive: true });
      await writeFile(app.configPath, world.good);
      await waitFor(async () => copyGone(world), 10_000, "the withdrawal completes within the ordinary retry once the file is back");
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
      await waitFor(async () => viewOf(app, linkId) === undefined || viewOf(app, linkId)?.state === "failing", 10_000, "one run with the broken entry");
      await stopTwice(world, since);
      await writeFile(app.configPath, world.good);
      await waitFor(async () => copyGone(world), 10_000, "the withdrawal completes within the ordinary retry");
    });
  });

  test("S3 · 运行中 remote.json 坏了、这期间 remote-unlinks.json 也读不出来 · 修好 remote.json 之后已有的运行时照样暂停，一次都不推", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      await writeFile(app.configPath, "{坏了");
      await app.store.record(S1, userItem("坏着的时候说的"));
      await waitFor(async () => viewOf(app, linkId)?.state === "failing", 10_000, "failing while damaged");
      await mkdir(intentsPath(app));
      const since = app.requests.length;
      await writeFile(app.configPath, world.good);
      await waitFor(
        async () => {
          const failure = viewOf(app, linkId)?.failure;
          return (failure?.reason === "local" && failure.cause === "intents-unreadable") || app.requests.slice(since).some((request) => request.cmd === "mirror-push");
        },
        10_000,
        "the runtime either pauses or uploads",
      );
      assert.deepEqual(app.requests.slice(since).filter((request) => request.cmd === "mirror-push"), [], "an existing runtime picks up the pause: nothing is pushed");
      const failure = viewOf(app, linkId)?.failure;
      assert.ok(failure?.reason === "local" && failure.cause === "intents-unreadable", `paused, and says why (${JSON.stringify(failure)})`);
      await rm(intentsPath(app), { recursive: true });
    });
  });
});
