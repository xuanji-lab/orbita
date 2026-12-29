/**
 * 验收矩阵 S2：一份会话记录（<id>.meta.json）读不出来。与共享着的会话无关的一份、引用者自己的一份、子会话的一份。
 * 每一格：正常 → 坏了（启动时就坏）→ 第一次 → 第二次 → 修好或移走 → 一次普通同步。界面上那一行的字段另有分支在定，
 * 这里只松松地看：被扣下的收回存在时，关联的视图里要有那份文件的名字；修好之后它不再出现。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  S1,
  S2,
  S3,
  S4,
  WS_PRIVATE,
  WS_SHARED,
  cloudOutputNames,
  inSync,
  linkWorkspace,
  makeScenarioApp,
  meta,
  nextRun,
  sessionsOnCloud,
  settled,
  userItem,
  wroteOutput,
  type ScenarioApp,
} from "./scenario-rig.test-util.ts";

const KID = S4;
const UNRELATED = S3;

const metaPath = (app: ScenarioApp, id: string): string => join(app.sessionsDir, `${id}.meta.json`);

function named(app: ScenarioApp, id: string): boolean {
  return JSON.stringify(app.views).includes(`${id}.meta.json`);
}

async function damage(app: ScenarioApp, id: string): Promise<string> {
  const good = await readFile(metaPath(app, id), "utf8");
  await writeFile(metaPath(app, id), "{坏了");
  return good;
}

async function restart(app: ScenarioApp): Promise<void> {
  await app.mirror.stop();
  await app.digests.flush();
  await app.boot();
}

async function syncNow(app: ScenarioApp): Promise<void> {
  await app.mirror.syncNow({ localWorkspaceId: WS_SHARED });
}

/** 一条与共享无关的会话（在没共享的工作区里） */
async function unrelatedSession(app: ScenarioApp): Promise<void> {
  await app.store.ensureSession(meta(UNRELATED, WS_PRIVATE, app.work));
  await app.store.record(UNRELATED, userItem("与共享无关的一条"));
}

/** S1 自己产出 a.md，它的子会话 KID 产出 old.md */
async function parentAndChild(app: ScenarioApp): Promise<string> {
  await writeFile(join(app.work, "a.md"), "A\n");
  await writeFile(join(app.work, "old.md"), "OLD\n");
  await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
  await app.store.record(S1, userItem("主任务"));
  for (const record of wroteOutput(join(app.work, "a.md"), "写好了 a.md")) await app.store.record(S1, record);
  await app.store.ensureSession(meta(KID, WS_SHARED, app.work, { parentId: S1, title: "子任务" }));
  await app.store.record(KID, userItem("子任务"));
  for (const record of wroteOutput(join(app.work, "old.md"), "写好了 old.md")) await app.store.record(KID, record);
  const linkId = await linkWorkspace(app, WS_SHARED);
  await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "a.md,old.md", 10_000, "both outputs on the linked computer");
  await settled(app, linkId, "normal");
  return linkId;
}

/** S1 在共享着的工作区里，经引用把 S2（没共享的工作区里）开给了同伴 */
async function referrerAndReferred(app: ScenarioApp): Promise<string> {
  await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
  await app.store.record(S1, userItem("引用者"));
  await app.store.ensureSession(meta(S2, WS_PRIVATE, app.work));
  await app.store.record(S2, userItem("被引用的"));
  const linkId = await linkWorkspace(app, WS_SHARED);
  assert.deepEqual(await app.mirror.openOnSend(S1, [S2]), [S2]);
  await waitFor(async () => (await sessionsOnCloud(app, linkId)).join() === [S1, S2].sort().join(), 10_000, "referred copy uploaded");
  await settled(app, linkId, "normal");
  return linkId;
}

async function within(run: (app: ScenarioApp) => Promise<void>): Promise<void> {
  const app = await makeScenarioApp();
  try {
    await run(app);
  } finally {
    await app.cleanup();
  }
}

describe("S2 · 一份 .meta.json 读不出来", { skip: POSIX_ONLY }, () => {
  for (const how of ["修好", "移走"] as const) {
    test(`S2 · 无关的一份坏了（启动时）、子会话删了 · 扣下的旧产出点名那份文件 · 第一次、第二次、${how}之后清掉旧产出`, async () => {
      await within(async (app) => {
        await unrelatedSession(app);
        const good = await damage(app, UNRELATED);
        await restart(app);
        const linkId = await parentAndChild(app);
        await app.store.remove(KID);
        for (const [call, trigger] of [
          ["call 1", () => app.store.record(S1, userItem("子任务删掉之后"))],
          ["call 2", () => app.store.setPinned(S1, true)],
        ] as const) {
          await nextRun(app, linkId, trigger, call);
          const names = await cloudOutputNames(app, linkId, S1);
          if (names.includes("old.md")) assert.ok(named(app, UNRELATED), `${call}: old.md is held back, so the view names ${UNRELATED}.meta.json (${JSON.stringify(app.views)})`);
        }
        if (how === "修好") await writeFile(metaPath(app, UNRELATED), good);
        else await rm(metaPath(app, UNRELATED));
        await nextRun(app, linkId, () => app.store.record(S1, userItem(`${how}之后`)), "after the repair");
        await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "a.md", 10_000, "the held-back old output is cleaned without a restart");
        assert.equal(named(app, UNRELATED), false, "the line goes once the file is repaired or removed");
      });
    });
  }

  test("S2 · 无关的一份坏了（启动时）、引用者改成留在本地 · 扣下的经引用副本点名那份文件 · 第一次、第二次、修好之后收回", async () => {
    await within(async (app) => {
      await unrelatedSession(app);
      const good = await damage(app, UNRELATED);
      await restart(app);
      const linkId = await referrerAndReferred(app);
      await nextRun(app, linkId, () => app.store.setKeepLocal(S1, true), "call 1");
      await waitFor(async () => !(await sessionsOnCloud(app, linkId)).includes(S1), 10_000, "the referrer's own copy taken back");
      for (const call of ["call 1", "call 2"]) {
        if (call === "call 2") await syncNow(app);
        if ((await sessionsOnCloud(app, linkId)).includes(S2)) assert.ok(named(app, UNRELATED), `${call}: the referred copy is held back, so the view names ${UNRELATED}.meta.json (${JSON.stringify(app.views)})`);
      }
      await writeFile(metaPath(app, UNRELATED), good);
      await syncNow(app);
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).length === 0, 10_000, "the held-back withdrawal happens without a restart");
      assert.equal(named(app, UNRELATED), false, "the line goes once the file is repaired");
    });
  });

  test("S2 · 引用者自己的那份坏了（启动时） · 它与经引用的副本留着并点名那份文件 · 第一次、第二次、移走（连日志一起删）之后两份都收回", async () => {
    await within(async (app) => {
      const linkId = await referrerAndReferred(app);
      await damage(app, S1);
      await restart(app);
      for (const call of ["call 1", "call 2"]) {
        await syncNow(app);
        assert.deepEqual(await sessionsOnCloud(app, linkId), [S1, S2].sort(), `${call}: nothing withdrawn while the referrer's record can't be read`);
        assert.ok(named(app, S1), `${call}: the view names ${S1}.meta.json (${JSON.stringify(app.views)})`);
      }
      await rm(metaPath(app, S1));
      await rm(join(app.sessionsDir, `${S1}.jsonl`));
      await syncNow(app);
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).length === 0, 10_000, "both copies withdrawn once the broken session is gone");
      assert.equal(named(app, S1), false, "the line goes");
    });
  });

  test("S2 · 子会话自己的那份坏了（启动时） · 它的产出在互联电脑上留着并点名那份文件 · 第一次、第二次、修好之后照旧", async () => {
    await within(async (app) => {
      const linkId = await parentAndChild(app);
      const good = await damage(app, KID);
      await restart(app);
      for (const call of ["call 1", "call 2"]) {
        await syncNow(app);
        assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["a.md", "old.md"], `${call}: the child's output is not deleted while its record can't be read`);
        assert.ok(named(app, KID), `${call}: the view names ${KID}.meta.json (${JSON.stringify(app.views)})`);
      }
      await writeFile(metaPath(app, KID), good);
      await syncNow(app);
      assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["a.md", "old.md"]);
      assert.ok(await inSync(app, linkId, S1));
      assert.equal(named(app, KID), false, "the line goes once the file is repaired");
    });
  });
});
