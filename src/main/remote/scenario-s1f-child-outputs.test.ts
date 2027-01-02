/**
 * 验收矩阵 S1（子会话的产出）：共享着的父会话有一份自己的产出，它的子会话有一份，两份都在互联电脑上父会话的产出里。
 * 子会话的 status.json 不在 / 坏了 / 记着 logOffset 0，它的日志又成了 0 字节：重启（启动时对账）、立即同步、到点对账、
 * 父会话的 meta 变了，再到第二、第三轮——都没有一次产出清单漏掉子会话那一项，那边的 index 与每一份内容逐字节原样。
 * 子会话的日志回来之后不点什么、不重启，照常的一轮（要等十分钟对账的就拨钟）就对上。
 * 子会话的日志换成了有字节、却一条完整的记录都没有的（一个换行、几个空格、一行坏 JSON）× status.json 四种：同样一项不动。
 * 对照：子会话日志不在（ENOENT）、status.json 记着 logOffset > 0、新建的空子会话（它名下本来什么都没有）照常是空的。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  FAST,
  HELPER_WAIT_MS,
  S1,
  S2,
  S3,
  S4,
  WS_SHARED,
  cloudFilesTree,
  cloudIndex,
  cloudOutputNames,
  filesSetsDropping,
  inSync,
  linkWorkspace,
  makeScenarioApp,
  meta,
  outputId,
  settled,
  userItem,
  viewOf,
  wroteOutput,
  type ScenarioApp,
} from "./scenario-rig.test-util.ts";

const KID = S4;
const NEW_KID = S3;

interface World {
  app: ScenarioApp;
  linkId: string;
  kidLog: string;
  kidStatus: string;
  kidOutputId: string;
}

/** S1 产出 own.md，它的子会话 KID 产出 kid.md；S2 是同一工作区里好好的一条 */
async function parentAndChild(): Promise<World> {
  const app = await makeScenarioApp();
  const own = join(app.work, "own.md");
  const kid = join(app.work, "kid.md");
  await writeFile(own, "# 父会话自己的\n");
  await writeFile(kid, "# 子会话的\n");
  await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
  await app.store.record(S1, userItem("主任务"));
  for (const record of wroteOutput(own, "写好了 own.md")) await app.store.record(S1, record);
  await app.store.ensureSession(meta(KID, WS_SHARED, app.work, { parentId: S1, title: "子任务" }));
  await app.store.record(KID, userItem("子任务"));
  for (const record of wroteOutput(kid, "写好了 kid.md")) await app.store.record(KID, record);
  await app.store.ensureSession(meta(S2, WS_SHARED, app.work));
  await app.store.record(S2, userItem("二"));
  const linkId = await linkWorkspace(app, WS_SHARED);
  await waitFor(async () => (await inSync(app, linkId, S1)) && (await inSync(app, linkId, S2)), HELPER_WAIT_MS, "the copies uploaded");
  await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "kid.md,own.md", HELPER_WAIT_MS, "both outputs on the linked computer");
  await settled(app, linkId, "normal");
  await app.digests.flush();
  return {
    app,
    linkId,
    kidLog: join(app.sessionsDir, `${KID}.jsonl`),
    kidStatus: join(app.sessionsDir, `${KID}.status.json`),
    kidOutputId: outputId(kid),
  };
}

/** 等这一轮跑完：syncedAt 变了，要对账的那几种还得见到这一轮发了 mirror-state */
async function roundDone(world: World, since: number, syncedBefore: number | null, reconciled: boolean, what: string): Promise<void> {
  const { app, linkId } = world;
  await waitFor(
    async () => {
      const view = viewOf(app, linkId);
      const ran = view !== undefined && view.syncedAt !== null && view.syncedAt !== syncedBefore && view.state === "synced";
      return ran && (!reconciled || app.requests.slice(since).some((request) => request.cmd === "mirror-state"));
    },
    HELPER_WAIT_MS,
    `${what}: the round ran to the end`,
  );
}

interface Round {
  name: string;
  reconciled: boolean;
  start: (world: World) => Promise<void>;
}

const syncNow = async (world: World): Promise<void> => world.app.mirror.syncNow({ localWorkspaceId: WS_SHARED });

const ROUNDS: readonly Round[] = [
  {
    name: "restart (start-up reconcile)",
    reconciled: true,
    start: async ({ app }) => {
      await app.mirror.stop();
      await app.digests.flush();
      await app.boot();
    },
  },
  { name: "sync now", reconciled: true, start: syncNow },
  {
    name: "the periodic reconcile",
    reconciled: true,
    start: async ({ app }) => {
      app.clock.ahead += FAST.reconcileMs ?? 0;
    },
  },
  { name: "the parent's meta changed", reconciled: false, start: async ({ app }) => app.store.setPinned(S1, true) },
  { name: "round 2 (sync now again)", reconciled: true, start: syncNow },
  { name: "round 3 (the parent's meta changed again)", reconciled: false, start: async ({ app }) => app.store.setPinned(S1, false) },
];

/** 停下、改盘上的子会话、再起来：改的时候没有哪一边的内存替它把 status.json 写回去 */
async function whileStopped(world: World, change: () => Promise<void>): Promise<void> {
  await world.app.mirror.stop();
  await world.app.digests.flush();
  await change();
  await world.app.boot();
}

/**
 * break_ 在停着的时候改子会话、回修好的办法；之后每一种起头的一轮：没有漏掉 kid.md 的产出清单，那边的产出逐字节原样。
 * 修好之后不点什么、不重启：拨过一次对账的钟，照常的一轮就对上
 */
async function walk(break_: (world: World) => Promise<() => Promise<void>>): Promise<void> {
  const world = await parentAndChild();
  const { app, linkId } = world;
  try {
    const before = await cloudFilesTree(app, linkId, S1);
    assert.ok("index.json" in before && Object.keys(before).length >= 3, `precondition: the index and both outputs are on the linked computer (${Object.keys(before).join(", ")})`);
    let repair: () => Promise<void> = async () => undefined;
    await whileStopped(world, async () => {
      repair = await break_(world);
    });
    const from = app.requests.length;
    for (const round of ROUNDS) {
      await app.store.record(S2, userItem(`${round.name} 之前二说的`));
      const since = app.requests.length;
      const syncedBefore = viewOf(app, linkId)?.syncedAt ?? null;
      await round.start(world);
      await roundDone(world, since, syncedBefore, round.reconciled, round.name);
      assert.deepEqual(filesSetsDropping(app.requests.slice(from), S1, world.kidOutputId), [], `${round.name}: no outputs list for the parent leaves the child's kid.md out`);
      assert.deepEqual(await cloudFilesTree(app, linkId, S1), before, `${round.name}: the parent's outputs index and every output file on the linked computer byte for byte`);
      assert.ok(await inSync(app, linkId, S2), `${round.name}: the other session synced`);
    }
    await repair();
    app.clock.ahead += FAST.reconcileMs ?? 0;
    await waitFor(
      async () => {
        const view = viewOf(app, linkId);
        return view?.state === "synced" && view.unreadableLogs === undefined && (await inSync(app, linkId, S1)) && (await cloudOutputNames(app, linkId, S1)).join() === "kid.md,own.md";
      },
      HELPER_WAIT_MS,
      "repaired: an ordinary round brings everything in line, no restart, nothing pressed",
    );
    assert.deepEqual(await cloudFilesTree(app, linkId, S1), before, "repaired: the outputs on the linked computer are the same files");
    assert.deepEqual(filesSetsDropping(app.requests.slice(from), S1, world.kidOutputId), [], "repaired: still no outputs list that leaves kid.md out");
  } finally {
    await app.cleanup();
  }
}

/** 子会话的日志成了 0 字节；修好 = 原样写回 */
async function emptied(world: World): Promise<() => Promise<void>> {
  const content = await readFile(world.kidLog, "utf8");
  await writeFile(world.kidLog, "");
  return async () => writeFile(world.kidLog, content);
}

describe("S1 · 子会话的日志成了 0 字节、它的 status.json 帮不上忙：父会话名下子会话的产出一样都不动", { skip: POSIX_ONLY }, () => {
  test("S1 · 子会话的 status.json 不在 · 重启、立即同步、到点对账、父会话 meta 变了、第二轮、第三轮都不漏 kid.md · 日志回来之后照常的一轮对上", async () => {
    await walk(async (world) => {
      await rm(world.kidStatus);
      return emptied(world);
    });
  });

  test("S1 · 子会话的 status.json 坏了 · 同上每一轮都不漏 kid.md · 日志回来之后照常的一轮对上", async () => {
    await walk(async (world) => {
      await writeFile(world.kidStatus, "{坏了");
      return emptied(world);
    });
  });

  test("S1 · 子会话的 status.json 记着 logOffset 0 · 同上每一轮都不漏 kid.md · 日志回来之后照常的一轮对上", async () => {
    await walk(async (world) => {
      const status = JSON.parse(await readFile(world.kidStatus, "utf8")) as Record<string, unknown>;
      await writeFile(world.kidStatus, JSON.stringify({ ...status, logOffset: 0 }));
      return emptied(world);
    });
  });
});

/** 子会话的日志换成了读得出、却一条完整的记录都没有的 content；修好 = 原样写回 */
function replacedWith(content: string): (world: World) => Promise<() => Promise<void>> {
  return async (world) => {
    const original = await readFile(world.kidLog, "utf8");
    await writeFile(world.kidLog, content);
    return async () => writeFile(world.kidLog, original);
  };
}

describe("S1 · 子会话的日志换成了有字节、却一条完整的记录都没有的（空行、空白、坏 JSON）：父会话名下子会话的产出一样都不动", { skip: POSIX_ONLY }, () => {
  const statuses: readonly (readonly [string, (world: World) => Promise<void>])[] = [
    ["status.json 不在", async (world) => rm(world.kidStatus)],
    ["status.json 坏了", async (world) => writeFile(world.kidStatus, "{坏了")],
    ["status.json 记着 logOffset 0", async (world) => writeFile(world.kidStatus, JSON.stringify({ ...(JSON.parse(await readFile(world.kidStatus, "utf8")) as object), logOffset: 0 }))],
    ["status.json 在、指纹对不上了", async () => undefined],
  ];
  for (const [what, content] of [
    ["一个换行", "\n"],
    ["几个空格加换行", "   \n"],
    ["一行坏 JSON", "{bad json}\n"],
  ] as const) for (const [status, spoil] of statuses) {
    test(`S1 · 子会话的日志换成了${what} · ${status} · 每一轮都不漏 kid.md · 日志回来之后照常的一轮对上`, async () => {
      await walk(async (world) => {
        await spoil(world);
        return replacedWith(content)(world);
      });
    });
  }
});

describe("S1 · 子会话产出的对照格", { skip: POSIX_ONLY }, () => {
  test("S1 · 对照：子会话的日志不在（ENOENT）、status.json 也不在 · 每一轮都不漏 kid.md · 日志回来之后照常的一轮对上", async () => {
    await walk(async (world) => {
      const content = await readFile(world.kidLog, "utf8");
      await rm(world.kidStatus);
      await rm(world.kidLog);
      return async () => writeFile(world.kidLog, content);
    });
  });

  test("S1 · 对照：子会话的 status.json 记着 logOffset > 0、日志成了 0 字节 · 每一轮都不漏 kid.md · 日志回来之后照常的一轮对上", async () => {
    await walk(async (world) => {
      const status = JSON.parse(await readFile(world.kidStatus, "utf8")) as { logOffset?: unknown };
      assert.ok(typeof status.logOffset === "number" && status.logOffset > 0, `precondition: the child's status.json records where it read up to (${JSON.stringify(status.logOffset)})`);
      return emptied(world);
    });
  });

  test("S1 · 对照：新建的空子会话（日志 0 字节、没有 status.json）名下什么都没有 · 父会话新的产出照传，index 里没有它的项", async () => {
    const world = await parentAndChild();
    const { app, linkId } = world;
    try {
      await whileStopped(world, async () => {
        await app.store.ensureSession(meta(NEW_KID, WS_SHARED, app.work, { parentId: S1, title: "新的子任务" }));
        await writeFile(join(app.sessionsDir, `${NEW_KID}.jsonl`), "");
        await rm(join(app.sessionsDir, `${NEW_KID}.status.json`), { force: true });
      });
      const later = join(app.work, "later.md");
      await writeFile(later, "# 后来的\n");
      for (const record of wroteOutput(later, "写好了 later.md")) await app.store.record(S1, record);
      await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "kid.md,later.md,own.md", HELPER_WAIT_MS, "the parent's new output is uploaded next to the two it had");
      assert.ok(!((await cloudIndex(app, linkId, S1))?.files ?? []).some((entry) => entry.by === "新的子任务"), "nothing is listed for the new empty child");
      await settled(app, linkId, "after the new output");
      assert.equal(viewOf(app, linkId)?.unreadableLogs, undefined, "the new empty child is not named as unreadable");
    } finally {
      await app.cleanup();
    }
  });
});
