/**
 * 验收矩阵 S1：一条共享着的会话的日志读不出来。每一格走同一条路：正常 → 弄坏 → 第一次同步 → 什么都不改再同步一次 → 修好 → 一次普通同步。
 * 本机这一侧按 index.ts 接（日志、状态摘要、产出、上传服务），互联电脑是临时 HOME 里真的助手。中间不重启、不关开互联。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRecord } from "../../shared/session.ts";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  HELPER_WAIT_MS,
  FsFaults,
  S1,
  S2,
  WS_SHARED,
  cloudCopy,
  cloudOutputNames,
  filesSetsDropping,
  inSync,
  linkWorkspace,
  makeScenarioApp,
  meta,
  nextRun,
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
  faults: FsFaults;
  linkId: string;
  log: string;
  report: string;
}

/** S1 有一份产出 report.md、日志比一个目录项大（目录占位时 stat 出来的大小比副本记着的字节数小）；S2 是同一工作区里好好的一条 */
async function normal(): Promise<World> {
  const app = await makeScenarioApp();
  const faults = new FsFaults();
  const report = join(app.work, "report.md");
  await writeFile(report, "# 报告\n");
  await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
  await app.store.record(S1, userItem(`把实验整理成报告：${"细节".repeat(3000)}`));
  for (const record of wroteOutput(report, "写好了 report.md")) await app.store.record(S1, record);
  await app.store.ensureSession(meta(S2, WS_SHARED, app.work));
  await app.store.record(S2, userItem("二"));
  const linkId = await linkWorkspace(app, WS_SHARED);
  await waitFor(async () => (await inSync(app, linkId, S1)) && (await inSync(app, linkId, S2)), HELPER_WAIT_MS, "both copies uploaded");
  await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "report.md", HELPER_WAIT_MS, "the output listed on the linked computer");
  await settled(app, linkId, "normal");
  const log = join(app.sessionsDir, `${S1}.jsonl`);
  faults.watch(log);
  return { app, faults, linkId, log, report };
}

const extraLine = (): string => `${JSON.stringify(userItem("日志回来之后多出来的一句"))}\n`;

async function syncNow(world: World): Promise<void> {
  await world.app.mirror.syncNow({ localWorkspaceId: WS_SHARED });
}

/** 读不出来的这一轮（第一次、第二次）之后：S1 的副本与产出原样、没有发出会删产出的请求、别的照传、关联不挂在同步中、没有留着的句柄 */
async function heldBack(world: World, call: string, copyBefore: string, since: number, named = true): Promise<void> {
  const { app, linkId } = world;
  assert.deepEqual(filesSetsDropping(app.requests.slice(since), S1, outputId(world.report)), [], `${call}: no request that empties S1's outputs`);
  assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["report.md"], `${call}: S1's outputs on the linked computer untouched`);
  assert.equal((await cloudCopy(app, linkId, S1))?.text, copyBefore, `${call}: S1's copy untouched`);
  assert.ok(await inSync(app, linkId, S2), `${call}: the other session synced`);
  const view = viewOf(app, linkId);
  assert.ok(view !== undefined, `${call}: the link is listed`);
  assert.notEqual(view.state, "syncing", `${call}: the link is not left syncing (${JSON.stringify(view)})`);
  assert.equal(view.pendingSessions, 0, `${call}: the pending count does not include S1`);
  assert.equal(world.faults.stillOpen(world.log), 0, `${call}: no handle on S1's log left open`);
  if (named) await skippedNamed(world, call);
  else assert.equal(view.unreadableLogs, undefined, `${call}: a log that is known gone is not named as unreadable`);
}

const SKIPPED_FILE = `sessions/${S1.slice(0, 8)}….jsonl`;

/** 跳过的那条在关联的视图上点名，界面那一行（中英）说出是哪份日志 */
async function skippedNamed(world: World, call: string): Promise<void> {
  const view = viewOf(world.app, world.linkId);
  assert.ok(view !== undefined);
  assert.deepEqual(view.unreadableLogs, [S1], `${call}: the view names the skipped session (${JSON.stringify(view)})`);
  const lines = await renderedShare(view);
  for (const [lang, rendered] of Object.entries(lines)) {
    assert.ok(rendered.local.some((line) => line.includes(SKIPPED_FILE)), `${call}: the ${lang} line names ${SKIPPED_FILE} (${JSON.stringify(rendered)})`);
  }
}

async function recovered(world: World): Promise<void> {
  const { app, linkId } = world;
  await syncNow(world);
  await waitFor(async () => inSync(app, linkId, S1), HELPER_WAIT_MS, "S1 uploaded by the first ordinary sync after the repair");
  assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["report.md"], "S1's output still there after the repair");
  await settled(app, linkId, "after the repair");
  assert.equal(viewOf(app, linkId)?.pendingSessions, 0);
  assert.equal(world.faults.stillOpen(world.log), 0, "no handle left open after the repair");
  const view = viewOf(app, linkId);
  assert.ok(view !== undefined, "after the repair the link is listed");
  assert.equal(view.unreadableLogs, undefined, "after the repair nothing is named as skipped");
  assert.deepEqual((await renderedShare(view)).en.local, [], "and no line says so");
}

/** break_ 之后同步两次、修好、同步一次；break_ 返回修好的办法 */
async function walk(world: World, break_: () => Promise<() => Promise<void>>, named = true): Promise<void> {
  const { app, linkId } = world;
  const copyBefore = (await cloudCopy(app, linkId, S1))?.text ?? "";
  let since = app.requests.length;
  const repair = await break_();
  await app.store.record(S2, userItem("二之后"));
  await syncNow(world);
  await waitFor(async () => inSync(app, linkId, S2), HELPER_WAIT_MS, "call 1: S2 uploaded");
  await heldBack(world, "call 1", copyBefore, since, named);
  since = app.requests.length;
  await syncNow(world);
  await heldBack(world, "call 2", copyBefore, since, named);
  await repair();
  await recovered(world);
}

async function within(run: (world: World) => Promise<void>): Promise<void> {
  const world = await normal();
  try {
    await run(world);
  } finally {
    world.faults.restore();
    await world.app.cleanup();
  }
}

describe("S1 · 一条共享会话的日志读不出来", { skip: POSIX_ONLY }, () => {
  test("S1 · 日志的位置上是个目录（真的目录） · 第一次、第二次、修好之后", async () => {
    await within(async (world) => {
      await walk(world, async () => {
        await rename(world.log, `${world.log}.aside`);
        await mkdir(world.log);
        await appendFile(`${world.log}.aside`, extraLine());
        return async () => {
          await rm(world.log, { recursive: true });
          await rename(`${world.log}.aside`, world.log);
        };
      });
    });
  });

  for (const code of ["EISDIR", "EBUSY", "EACCES", "ELOOP"]) {
    test(`S1 · 整份替换之后 open 成功、换代暂存已登记、read 报 ${code} · 第一次、第二次、修好之后`, async () => {
      await within(async (world) => {
        await walk(world, async () => {
          world.faults.failAt(world.log, "read", code);
          const lines = (await readFile(world.log, "utf8")).split("\n").filter((line) => line.trim() !== "");
          const records = [...lines.map((line) => JSON.parse(line) as SessionRecord), userItem("导入更新带来的一句")];
          await world.app.store.commitImportUpdate(S1, records, { recentQueries: [], stats: null, updatedAt: 3000 });
          return async () => world.faults.heal(world.log);
        });
      });
    });
  }

  for (const code of ["EBUSY", "EACCES", "ELOOP"]) {
    test(`S1 · 日志多了一行、open 报 ${code} · 第一次、第二次、修好之后`, async () => {
      await within(async (world) => {
        await walk(world, async () => {
          await appendFile(world.log, extraLine());
          world.faults.failAt(world.log, "open", code);
          return async () => world.faults.heal(world.log);
        });
      });
    });
  }

  test("S1 · 重启时日志是 0 字节、被别的程序独占（open 报 EBUSY）、状态摘要还没落盘 · 第一次、第二次、修好之后", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      const copyBefore = (await cloudCopy(app, linkId, S1))?.text ?? "";
      const content = await readFile(world.log, "utf8");
      await app.mirror.stop();
      await app.digests.flush();
      await writeFile(world.log, "");
      await rm(join(app.sessionsDir, `${S1}.status.json`), { force: true });
      world.faults.failAt(world.log, "open", "EBUSY");
      let since = app.requests.length;
      await app.boot();
      await app.store.record(S2, userItem("重启之后二说的"));
      await syncNow(world);
      await waitFor(async () => inSync(app, linkId, S2), HELPER_WAIT_MS, "call 1: S2 uploaded");
      await heldBack(world, "call 1", copyBefore, since);
      since = app.requests.length;
      await syncNow(world);
      await heldBack(world, "call 2", copyBefore, since);
      await writeFile(world.log, content + extraLine());
      world.faults.heal(world.log);
      await recovered(world);
    });
  });

  test("S1 · 日志刚整份换掉就被别的程序截成 0 字节并独占（open 报 EBUSY），状态摘要待重算 · 第一次（排着的那一轮）、第二次（只改了 meta 的一轮）、修好之后", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      const copyBefore = (await cloudCopy(app, linkId, S1))?.text ?? "";
      const lines = (await readFile(world.log, "utf8")).split("\n").filter((line) => line.trim() !== "");
      const records = [...lines.map((line) => JSON.parse(line) as SessionRecord), userItem("导入更新带来的一句")];
      app.interpose.logReplaced = (id) => {
        if (id !== S1) return;
        writeFileSync(world.log, "");
        world.faults.failAt(world.log, "open", "EBUSY");
      };
      let since = app.requests.length;
      await nextRun(app, linkId, async () => {
        await app.store.commitImportUpdate(S1, records, { recentQueries: [], stats: null, updatedAt: 3000 });
        await app.store.record(S2, userItem("二之后"));
      }, "call 1");
      await waitFor(async () => inSync(app, linkId, S2), HELPER_WAIT_MS, "call 1: S2 uploaded");
      await heldBack(world, "call 1", copyBefore, since);
      since = app.requests.length;
      await nextRun(app, linkId, () => app.store.setPinned(S1, true), "call 2");
      await heldBack(world, "call 2", copyBefore, since);
      app.interpose.logReplaced = undefined;
      await writeFile(world.log, `${records.map((record) => JSON.stringify(record)).join("\n")}\n${extraLine()}`);
      world.faults.heal(world.log);
      await recovered(world);
    });
  });

  test("S1 · 日志暂时不在（ENOENT，meta 还在）：照今天的样子不传不删 · 第一次、第二次、回来之后", async () => {
    await within(async (world) => {
      await walk(world, async () => {
        await rename(world.log, `${world.log}.aside`);
        await appendFile(`${world.log}.aside`, extraLine());
        return async () => rename(`${world.log}.aside`, world.log);
      }, false);
    });
  });

  test("S1 · read 抛出不带 errno 的错：照样报出来（关联 failing），不删产出 · 第一次、第二次、修好之后", async () => {
    await within(async (world) => {
      const { app, linkId } = world;
      const copyBefore = (await cloudCopy(app, linkId, S1))?.text ?? "";
      let since = app.requests.length;
      await appendFile(world.log, extraLine());
      world.faults.failAt(world.log, "read", null);
      for (const call of ["call 1", "call 2"]) {
        await syncNow(world);
        const view = viewOf(app, linkId);
        assert.equal(view?.state, "failing", `${call}: surfaces (${JSON.stringify(view)})`);
        assert.notEqual(view?.failure, null, `${call}: with a reason`);
        assert.deepEqual(filesSetsDropping(app.requests.slice(since), S1, outputId(world.report)), [], `${call}: no request that empties S1's outputs`);
        assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["report.md"], `${call}: outputs untouched`);
        assert.equal((await cloudCopy(app, linkId, S1))?.text, copyBefore, `${call}: copy untouched`);
        assert.equal(world.faults.stillOpen(world.log), 0, `${call}: no handle left open`);
        since = app.requests.length;
      }
      world.faults.heal(world.log);
      await recovered(world);
    });
  });
});
