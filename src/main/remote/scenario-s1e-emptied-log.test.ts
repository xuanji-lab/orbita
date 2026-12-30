/**
 * 验收矩阵 S1（A-R6-01）：一条共享会话在互联电脑上有副本与产出，本机日志成了 0 字节（也有：同名的是个目录、悬空的软链）。
 * 之后每一种起头的一轮——重启（启动时对账）、立即同步、到点对账、这条的 meta 变了，再加第二、第三轮——都不碰那边：
 * 副本的代与字节、产出的 index 与每一份文件原样，这条点名跳过，哪边都不留临时文件。日志回来之后不点什么、不重启，照常的一轮就传上。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NO_SYMLINKS } from "../../shared/test-env.test-util.ts";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  FAST,
  HELPER_WAIT_MS,
  S1,
  S2,
  WS_SHARED,
  cloudOutputNames,
  copiesDir,
  filesSetsDropping,
  inSync,
  linkWorkspace,
  makeScenarioApp,
  meta,
  orAbsent,
  outputId,
  renderedShare,
  settled,
  userItem,
  viewOf,
  wroteOutput,
  type ScenarioApp,
} from "./scenario-rig.test-util.ts";

interface World {
  app: ScenarioApp;
  linkId: string;
  log: string;
  report: string;
}

/** S1 有两份产出（report.md、plot.png）；S2 是同一工作区里好好的一条 */
async function shared(): Promise<World> {
  const app = await makeScenarioApp();
  const report = join(app.work, "report.md");
  const plot = join(app.work, "plot.png");
  await writeFile(report, "# 报告\n");
  await writeFile(plot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
  await app.store.record(S1, userItem("把实验整理成报告"));
  for (const record of wroteOutput(report, "写好了 report.md")) await app.store.record(S1, record);
  for (const record of wroteOutput(plot, "画好了 plot.png")) await app.store.record(S1, record);
  await app.store.ensureSession(meta(S2, WS_SHARED, app.work));
  await app.store.record(S2, userItem("二"));
  const linkId = await linkWorkspace(app, WS_SHARED);
  await waitFor(async () => (await inSync(app, linkId, S1)) && (await inSync(app, linkId, S2)), HELPER_WAIT_MS, "both copies uploaded");
  await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "plot.png,report.md", HELPER_WAIT_MS, "both outputs on the linked computer");
  await settled(app, linkId, "normal");
  return { app, linkId, log: join(app.sessionsDir, `${S1}.jsonl`), report };
}

/** 一棵目录：相对路径 → 内容（base64；软链记它指向哪） */
async function treeOf(root: string, prefix = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await orAbsent(readdir(join(root, prefix), { withFileTypes: true }), [])) {
    const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, await treeOf(root, name));
    else if (entry.isSymbolicLink()) out[name] = `link → ${await readlink(join(root, name))}`;
    else out[name] = (await readFile(join(root, name))).toString("base64");
  }
  return out;
}

interface CloudSide {
  /** 副本提交点里的代与字节，和那一代日志的全部字节 */
  copy: { generation: unknown; bytes: unknown; log: string };
  /** files/<S1>/ 下的一切：index.json 与每一份产出 */
  files: Record<string, string>;
}

async function cloudSide(world: World): Promise<CloudSide> {
  const sessions = join(copiesDir(world.app, world.linkId), "sessions");
  const committed = JSON.parse(await readFile(join(sessions, `${S1}.meta.json`), "utf8")) as { generation?: unknown; bytes?: unknown };
  const log = await readFile(join(sessions, `${S1}.g${String(committed.generation)}.jsonl`));
  return {
    copy: { generation: committed.generation, bytes: committed.bytes, log: log.toString("base64") },
    files: await treeOf(join(copiesDir(world.app, world.linkId), "files", S1)),
  };
}

const TEMP = /\.part$|\.partial$|\.tmp$|\.tmp-\d+$/;

/** 本机会话目录、remote.json 那一层、互联电脑上这条关联的目录里，名字像临时文件的 */
async function leftovers(world: World): Promise<string[]> {
  const places = [world.app.sessionsDir, dirname(world.app.configPath), copiesDir(world.app, world.linkId)];
  const found: string[] = [];
  for (const place of places) for (const name of Object.keys(await treeOf(place))) if (TEMP.test(name)) found.push(join(place, name));
  return found;
}

const SKIPPED_FILE = `sessions/${S1.slice(0, 8)}….jsonl`;

/** 这一轮跑完之后：没有发会删 S1 产出的请求；副本与产出逐字节原样；S1 点名跳过（named）；S2 照传；不留临时文件 */
async function untouched(world: World, round: string, before: CloudSide, since: number, named: boolean): Promise<void> {
  const { app, linkId } = world;
  assert.deepEqual(filesSetsDropping(app.requests.slice(since), S1, outputId(world.report)), [], `${round}: no request that empties S1's outputs`);
  const now = await cloudSide(world);
  assert.deepEqual(now.files, before.files, `${round}: S1's outputs index and every output file on the linked computer byte for byte`);
  assert.deepEqual(now.copy, before.copy, `${round}: S1's copy (generation, bytes, log) unchanged`);
  await waitFor(async () => inSync(app, linkId, S2), HELPER_WAIT_MS, `${round}: S2 uploaded`);
  const view = viewOf(app, linkId);
  assert.ok(view !== undefined, `${round}: the link is listed`);
  assert.notEqual(view.state, "syncing", `${round}: the link is not left syncing (${JSON.stringify(view)})`);
  if (named) {
    assert.deepEqual(view.unreadableLogs, [S1], `${round}: the view names the skipped session (${JSON.stringify(view)})`);
    for (const [lang, rendered] of Object.entries(await renderedShare(view))) {
      assert.ok(rendered.local.some((line) => line.includes(SKIPPED_FILE)), `${round}: the ${lang} line names ${SKIPPED_FILE} (${JSON.stringify(rendered)})`);
    }
  }
  assert.deepEqual(await leftovers(world), [], `${round}: no temp files left on either side`);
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
  { name: "S1's meta changed", reconciled: false, start: async ({ app }) => app.store.setPinned(S1, true) },
  { name: "round 2 (sync now again)", reconciled: true, start: syncNow },
  { name: "round 3 (S1's meta changed again)", reconciled: false, start: async ({ app }) => app.store.setPinned(S1, false) },
];

const extraLine = (): string => `${JSON.stringify(userItem("日志回来之后多出来的一句"))}\n`;

/**
 * break_ 弄坏 S1 的日志、回修好的办法；之后每一种起头的一轮都原样；修好后不点什么、不重启，照常的一轮传上。
 * named = 读不出来、点名跳过的那几种：它们本来就到点重试，修好之后什么都不用做；不点名的（悬空软链同「不在」）等下一次到点对账
 */
async function walk(break_: (world: World) => Promise<() => Promise<void>>, named: boolean): Promise<void> {
  const world = await shared();
  const { app, linkId } = world;
  try {
    const before = await cloudSide(world);
    assert.ok("index.json" in before.files && Object.keys(before.files).length >= 3,`precondition: the index and both outputs are on the linked computer (${Object.keys(before.files).join(", ")})`);
    assert.deepEqual(await leftovers(world), [], "precondition: no temp files before");
    const repair = await break_(world);
    for (const round of ROUNDS) {
      await app.store.record(S2, userItem(`${round.name} 之前二说的`));
      const since = app.requests.length;
      const syncedBefore = viewOf(app, linkId)?.syncedAt ?? null;
      await round.start(world);
      await roundDone(world, since, syncedBefore, round.reconciled, round.name);
      await untouched(world, round.name, before, since, named);
    }
    await repair();
    if (!named) app.clock.ahead += FAST.reconcileMs ?? 0;
    await waitFor(async () => inSync(app, linkId, S1), HELPER_WAIT_MS, "repaired: an ordinary round uploads S1, no restart, nothing pressed");
    assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["plot.png", "report.md"], "repaired: S1's outputs are still listed");
    assert.deepEqual((await cloudSide(world)).files, before.files, "repaired: the outputs on the linked computer are the same files");
    // 副本在那边对上了，那一轮的视图可能还没推出来：等它推出来，再看它
    await waitFor(
      async () => {
        const view = viewOf(app, linkId);
        return view?.state === "synced" && view.unreadableLogs === undefined;
      },
      HELPER_WAIT_MS,
      "repaired: the round that uploaded S1 shows the link synced and names nothing as skipped",
    );
    assert.deepEqual(await leftovers(world), [], "repaired: no temp files left");
  } finally {
    await app.cleanup();
  }
}

describe("S1 · 本机日志成了 0 字节（A-R6-01）：互联电脑上的副本与产出一样都不动", { skip: POSIX_ONLY }, () => {
  test("S1 · 日志被截成 0 字节 · 重启、立即同步、到点对账、meta 变了、第二轮、第三轮都不动副本与产出，点名跳过 · 回来之后照常的一轮传上", async () => {
    await walk(async ({ log }) => {
      const content = await readFile(log, "utf8");
      await writeFile(log, "");
      return async () => writeFile(log, content + extraLine());
    }, true);
  });

  test("S1 · 日志的位置上是个目录 · 同上每一种起头的一轮都不动副本与产出，点名跳过 · 放回去之后照常的一轮传上", async () => {
    await walk(async ({ log }) => {
      await rename(log, `${log}.aside`);
      await mkdir(log);
      await appendFile(`${log}.aside`, extraLine());
      return async () => {
        await rm(log, { recursive: true });
        await rename(`${log}.aside`, log);
      };
    }, true);
  });

  test("S1 · 日志的位置上是个悬空的软链 · 同上每一种起头的一轮都不动副本与产出 · 放回去之后照常的一轮传上", { skip: NO_SYMLINKS }, async () => {
    await walk(async ({ log }) => {
      await rename(log, `${log}.aside`);
      await appendFile(`${log}.aside`, extraLine());
      await symlink(join(dirname(log), "nowhere.jsonl"), log);
      return async () => {
        await rm(log);
        await rename(`${log}.aside`, log);
      };
    }, false);
  });
});
