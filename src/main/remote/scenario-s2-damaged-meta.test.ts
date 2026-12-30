/**
 * 验收矩阵 S2：一份会话记录（<id>.meta.json）读不出来。与共享着的会话无关的一份、引用者自己的一份、子会话的一份。
 * 每一格：正常 → 坏了 → 第一次 → 第二次 → 修好或移走 → 一次普通同步。被扣下的收回存在时，关联的视图在 heldBy 里点名那条会话，
 * 界面那一行（中英）说出那份 .meta.json；修好之后两样都没了。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  HELPER_WAIT_MS,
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
  renderedShare,
  sessionsOnCloud,
  settled,
  userItem,
  viewOf,
  wroteOutput,
  type ScenarioApp,
} from "./scenario-rig.test-util.ts";

const KID = S4;
const UNRELATED = S3;
/** 同一个共享工作区里、这条关联上有副本的另一条：它读不出来时，可能就是被引用那条的引用者 */
const OTHER_ON_LINK = S3;

const metaPath = (app: ScenarioApp, id: string): string => join(app.sessionsDir, `${id}.meta.json`);

const heldFile = (id: string): string => `sessions/${id.slice(0, 8)}….meta.json`;

async function assertNamed(app: ScenarioApp, linkId: string, id: string, what: string): Promise<void> {
  const view = viewOf(app, linkId);
  assert.ok(view !== undefined, `${what}: the link is listed`);
  assert.ok(view.heldBy?.includes(id) === true, `${what}: the view holds back for ${id} (${JSON.stringify(view)})`);
  const lines = await renderedShare(view);
  for (const [lang, rendered] of Object.entries(lines)) {
    assert.ok(rendered.local.some((line) => line.includes(heldFile(id))), `${what}: the ${lang} line names ${heldFile(id)} (${JSON.stringify(rendered)})`);
  }
}

async function assertNotNamed(app: ScenarioApp, linkId: string, what: string): Promise<void> {
  const view = viewOf(app, linkId);
  assert.ok(view !== undefined, `${what}: the link is listed`);
  assert.equal(view.heldBy, undefined, `${what}: nothing is held back any more (${JSON.stringify(view)})`);
  assert.deepEqual((await renderedShare(view)).en.local, [], `${what}: and no line says so`);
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
  await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "a.md,old.md", HELPER_WAIT_MS, "both outputs on the linked computer");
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
  await waitFor(async () => (await sessionsOnCloud(app, linkId)).join() === [S1, S2].sort().join(), HELPER_WAIT_MS, "referred copy uploaded");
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
          assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["a.md", "old.md"], `${call}: old.md is held back while it can't be told whose it is`);
          await assertNamed(app, linkId, UNRELATED, `${call}: old.md is held back`);
        }
        if (how === "修好") await writeFile(metaPath(app, UNRELATED), good);
        else await rm(metaPath(app, UNRELATED));
        await nextRun(app, linkId, () => app.store.record(S1, userItem(`${how}之后`)), "after the repair");
        await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "a.md", HELPER_WAIT_MS, "the held-back old output is cleaned without a restart");
        await assertNotNamed(app, linkId, `${how}: the line goes`);
      });
    });
  }

  test("S2 · 这条关联上另有一条（可能是引用者）的那份坏了（启动时）、引用者改成留在本地 · 扣下的经引用副本点名那份文件 · 第一次、第二次、修好之后收回", async () => {
    await within(async (app) => {
      await app.store.ensureSession(meta(OTHER_ON_LINK, WS_SHARED, app.work));
      await app.store.record(OTHER_ON_LINK, userItem("同一个工作区里的另一条"));
      await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
      await app.store.record(S1, userItem("引用者"));
      await app.store.ensureSession(meta(S2, WS_PRIVATE, app.work));
      await app.store.record(S2, userItem("被引用的"));
      const linkId = await linkWorkspace(app, WS_SHARED);
      assert.deepEqual(await app.mirror.openOnSend(S1, [S2]), [S2]);
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).join() === [S1, S2, OTHER_ON_LINK].sort().join(), HELPER_WAIT_MS, "all three copies uploaded");
      await settled(app, linkId, "normal");
      const good = await damage(app, OTHER_ON_LINK);
      await restart(app);
      await nextRun(app, linkId, () => app.store.setKeepLocal(S1, true), "call 1");
      await waitFor(async () => !(await sessionsOnCloud(app, linkId)).includes(S1), HELPER_WAIT_MS, "the referrer's own copy taken back");
      for (const call of ["call 1", "call 2"]) {
        if (call === "call 2") await nextRun(app, linkId, () => syncNow(app), call);
        assert.deepEqual(await sessionsOnCloud(app, linkId), [S2, OTHER_ON_LINK].sort(), `${call}: the referred copy is held back (and the unreadable one's own copy kept)`);
        await assertNamed(app, linkId, OTHER_ON_LINK, `${call}: the referred copy is held back`);
      }
      await writeFile(metaPath(app, OTHER_ON_LINK), good);
      await syncNow(app);
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).join() === OTHER_ON_LINK, HELPER_WAIT_MS, "the held-back withdrawal happens without a restart");
      await assertNotNamed(app, linkId, "repaired: the line goes");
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
        await assertNamed(app, linkId, S1, call);
      }
      await rm(metaPath(app, S1));
      await rm(join(app.sessionsDir, `${S1}.jsonl`));
      await syncNow(app);
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).length === 0, HELPER_WAIT_MS, "both copies withdrawn once the broken session is gone");
      await assertNotNamed(app, linkId, "removed: the line goes");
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
        await assertNamed(app, linkId, KID, call);
      }
      await writeFile(metaPath(app, KID), good);
      await syncNow(app);
      assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["a.md", "old.md"]);
      assert.ok(await inSync(app, linkId, S1));
      await assertNotNamed(app, linkId, "repaired: the line goes");
    });
  });

  test("S2 · 子会话自己的那份运行中坏了（下一次写它时才发觉）· 它的产出在互联电脑上原样留着 · 第一次、第二次、修好之后删了的照常清掉", async () => {
    await within(async (app) => {
      const linkId = await parentAndChild(app);
      const good = await damage(app, KID);
      await app.store.rename(KID, "子任务（改名）");
      assert.equal(await readFile(metaPath(app, KID), "utf8"), "{坏了", "the damaged record is left as it is");
      assert.deepEqual([...(await app.store.unreadableMetas())], [KID], "the store noticed at that write, no restart");
      for (const [call, trigger] of [
        ["call 1", () => app.store.record(S1, userItem("子会话的记录坏了之后"))],
        ["call 2", () => syncNow(app)],
      ] as const) {
        await nextRun(app, linkId, trigger, call);
        assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["a.md", "old.md"], `${call}: the child's output is not deleted while its record can't be read`);
      }
      await writeFile(metaPath(app, KID), good);
      await rm(join(app.work, "old.md"));
      await nextRun(app, linkId, () => app.store.record(S1, userItem("修好之后")), "after the repair");
      await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "a.md", HELPER_WAIT_MS, "a deleted output is cleaned once the record reads again, no restart");
      await assertNotNamed(app, linkId, "repaired");
    });
  });

  test("S2 · 无关的一份运行中坏了（下一次写它时才发觉）、子会话删了 · 扣下的旧产出点名那份文件 · 第一次、第二次、修好之后清掉旧产出", async () => {
    await within(async (app) => {
      await unrelatedSession(app);
      const linkId = await parentAndChild(app);
      const good = await damage(app, UNRELATED);
      await app.store.rename(UNRELATED, "无关（改名）");
      assert.deepEqual([...(await app.store.unreadableMetas())], [UNRELATED], "the store noticed at that write, no restart");
      await app.store.remove(KID);
      for (const [call, trigger] of [
        ["call 1", () => app.store.record(S1, userItem("子任务删掉之后"))],
        ["call 2", () => app.store.setPinned(S1, true)],
      ] as const) {
        await nextRun(app, linkId, trigger, call);
        assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["a.md", "old.md"], `${call}: old.md is held back while it can't be told whose it is`);
        await assertNamed(app, linkId, UNRELATED, `${call}: old.md is held back`);
      }
      await writeFile(metaPath(app, UNRELATED), good);
      await nextRun(app, linkId, () => app.store.record(S1, userItem("修好之后")), "after the repair");
      await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "a.md", HELPER_WAIT_MS, "the held-back old output is cleaned without a restart");
      await assertNotNamed(app, linkId, "repaired");
    });
  });
});
