/**
 * 验收矩阵 S1c：盘上的 status.json 跟眼下这份日志对不上（记的偏移落在第一条记录中间 / 落在别的内容的行界上 / 超过日志末尾，
 * 记着一份这份日志从没产出过的文件）。第一次同步、第二次同步、写一句、重启，互联电脑上的产出清单都恰好是这份日志产出的：
 * 第一条记录不丢，记着的旧产出不留。偏移都是写明的数，不从哪个平台报的大小里来。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRecord, TranscriptRecord } from "../../shared/session.ts";
import { foldStatusRecords } from "../../shared/status-digest.ts";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  HELPER_WAIT_MS,
  S1,
  WS_SHARED,
  cloudOutputNames,
  linkWorkspace,
  makeScenarioApp,
  meta,
  nextRun,
  settled,
  userItem,
  wroteOutput,
  type ScenarioApp,
} from "./scenario-rig.test-util.ts";

/** 这份日志真产出的：第一条记录（回答）点了 first.md，后面一轮点了 second.md */
const REAL = ["first.md", "second.md"];

interface World {
  app: ScenarioApp;
  linkId: string;
  log: string;
  statusFile: string;
  firstLineBytes: number;
}

async function normal(app: ScenarioApp): Promise<World> {
  for (const name of [...REAL, "third.md", "stale.md"]) await writeFile(join(app.work, name), `# ${name}\n`);
  await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
  const [reply, turn] = wroteOutput(join(app.work, "first.md"), `写好了 first.md：${"细节".repeat(400)}`);
  await app.store.record(S1, reply as SessionRecord);
  await app.store.record(S1, turn as SessionRecord);
  await app.store.record(S1, userItem("再写一份"));
  for (const record of wroteOutput(join(app.work, "second.md"), "写好了 second.md")) await app.store.record(S1, record);
  const linkId = await linkWorkspace(app, WS_SHARED);
  await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === REAL.join(), HELPER_WAIT_MS, "the real outputs on the linked computer");
  await settled(app, linkId, "normal");
  const log = join(app.sessionsDir, `${S1}.jsonl`);
  const text = await readFile(log, "utf8");
  return { app, linkId, log, statusFile: join(app.sessionsDir, `${S1}.status.json`), firstLineBytes: Buffer.byteLength(text.slice(0, text.indexOf("\n") + 1)) };
}

/** 一份「上次记下的」摘要：偏移是给定的数，内容是另一段日志（只产出过 stale.md） */
async function staleStatus(world: World, logOffset: number): Promise<void> {
  const state = foldStatusRecords(wroteOutput(join(world.app.work, "stale.md"), "写好了 stale.md") as unknown as TranscriptRecord[]);
  await writeFile(world.statusFile, JSON.stringify({ version: 1, logOffset, state }));
}

async function stopApp(app: ScenarioApp): Promise<void> {
  await app.mirror.stop();
  await app.digests.flush();
}

async function syncNow(app: ScenarioApp): Promise<void> {
  await app.mirror.syncNow({ localWorkspaceId: WS_SHARED });
}

async function outputsAre(world: World, expected: readonly string[], what: string): Promise<void> {
  assert.deepEqual(await cloudOutputNames(world.app, world.linkId, S1), [...expected], `${what}: the outputs index is exactly what the log produces`);
}

/** 起来之后：第一次、第二次同步，写一句（又产出 third.md），重启 */
async function walk(world: World): Promise<void> {
  const { app, linkId } = world;
  for (const call of ["call 1", "call 2"]) {
    await nextRun(app, linkId, () => syncNow(app), call);
    await outputsAre(world, REAL, call);
  }
  for (const record of wroteOutput(join(app.work, "third.md"), "写好了 third.md")) await app.store.record(S1, record);
  const withThird = [...REAL, "third.md"].sort();
  await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).includes("third.md"), HELPER_WAIT_MS, "the new output is listed");
  await settled(app, linkId, "after an edit");
  await outputsAre(world, withThird, "after an edit");
  await stopApp(app);
  await app.boot();
  await nextRun(app, linkId, () => syncNow(app), "after a restart");
  await outputsAre(world, withThird, "after a restart");
}

async function within(run: (world: World) => Promise<void>): Promise<void> {
  const app = await makeScenarioApp();
  try {
    await run(await normal(app));
  } finally {
    await app.cleanup();
  }
}

describe("S1c · 盘上的 status.json 跟眼下的日志对不上", { skip: POSIX_ONLY }, () => {
  for (const [label, offsetOf] of [
    ["偏移落在第一条记录中间", (world: World) => Math.floor(world.firstLineBytes / 2)],
    ["偏移恰在一个行界上、记的却是别的内容", (world: World) => world.firstLineBytes],
  ] as const) {
    test(`S1c · ${label}、记着日志从没产出过的 stale.md · 第一次、第二次、写一句、重启，产出清单都恰好是这份日志的`, async () => {
      await within(async (world) => {
        await stopApp(world.app);
        await staleStatus(world, offsetOf(world));
        await world.app.boot();
        await walk(world);
      });
    });
  }

  test("S1c · 偏移超过日志末尾、记着 stale.md · 第一次、第二次、写一句、重启，产出清单都恰好是这份日志的", async () => {
    await within(async (world) => {
      await stopApp(world.app);
      await staleStatus(world, (await stat(world.log)).size + 4096);
      await world.app.boot();
      await walk(world);
    });
  });

  test("S1c · 日志的位置上先是个目录、跑了两轮才放回，status.json 的偏移落在第一条记录中间 · 放回之后第一次、第二次、写一句、重启，产出清单都恰好是这份日志的", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      await stopApp(app);
      await rename(world.log, `${world.log}.aside`);
      await mkdir(world.log);
      await staleStatus(world, Math.floor(world.firstLineBytes / 2));
      await app.boot();
      for (const call of ["directory 1", "directory 2"]) {
        await nextRun(app, linkId, () => syncNow(app), call);
        await outputsAre(world, REAL, `${call}: held back while the log can't be read`);
      }
      await rm(world.log, { recursive: true });
      await rename(`${world.log}.aside`, world.log);
      await walk(world);
    });
  });
});
