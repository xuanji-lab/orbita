/**
 * 验收矩阵 S13：对账之后（启动、立即同步）产出什么都没变，就一份产出都不重传、产出清单也不重写。
 * 对账那一轮本身、与之后一次普通的一轮（只改了 meta、或多了一句话）都不发 mirror-file-put / mirror-files-set。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  HELPER_WAIT_MS,
  S1,
  WS_SHARED,
  cloudOutputNames,
  inSync,
  linkWorkspace,
  makeScenarioApp,
  meta,
  nextRun,
  settled,
  userItem,
  viewOf,
  wroteOutput,
  type ScenarioApp,
  type SentRequest,
} from "./scenario-rig.test-util.ts";

const FILE_WRITES = new Set(["mirror-file-put", "mirror-files-set"]);

const fileWrites = (requests: readonly SentRequest[]): string[] => requests.filter((request) => FILE_WRITES.has(request.cmd)).map((request) => request.cmd);

async function shared(): Promise<{ app: ScenarioApp; linkId: string }> {
  const app = await makeScenarioApp();
  await writeFile(join(app.work, "report.md"), "# 报告\n");
  await writeFile(join(app.work, "plot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
  await app.store.record(S1, userItem("把实验整理成报告"));
  for (const record of wroteOutput(join(app.work, "report.md"), "写好了 report.md")) await app.store.record(S1, record);
  for (const record of wroteOutput(join(app.work, "plot.png"), "画好了 plot.png")) await app.store.record(S1, record);
  const linkId = await linkWorkspace(app, WS_SHARED);
  await waitFor(async () => (await cloudOutputNames(app, linkId, S1)).join() === "plot.png,report.md", HELPER_WAIT_MS, "both outputs on the linked computer");
  await settled(app, linkId, "normal");
  return { app, linkId };
}

/** 对账那一轮与之后两次普通的一轮：一次产出写都不发，副本照常同步 */
async function quietAfter(app: ScenarioApp, linkId: string, reconcile: () => Promise<void>, what: string): Promise<void> {
  let since = app.requests.length;
  await reconcile();
  await waitFor(
    async () => app.requests.slice(since).some((request) => request.cmd === "mirror-state") && viewOf(app, linkId)?.state === "synced" && viewOf(app, linkId)?.syncedAt !== null,
    HELPER_WAIT_MS,
    `${what}: the reconcile ran to the end`,
  );
  assert.deepEqual(fileWrites(app.requests.slice(since)), [], `${what}: the reconcile itself re-sends no output`);
  for (const [run, trigger] of [
    ["a meta-only run", () => app.store.setPinned(S1, true)],
    ["a run with one more line", () => app.store.record(S1, userItem("再看一眼"))],
  ] as const) {
    since = app.requests.length;
    await nextRun(app, linkId, trigger, `${what}: ${run}`);
    assert.deepEqual(fileWrites(app.requests.slice(since)), [], `${what}: ${run} sends no mirror-file-put and no mirror-files-set`);
  }
  assert.ok(await inSync(app, linkId, S1), `${what}: the copy is in sync`);
  assert.deepEqual(await cloudOutputNames(app, linkId, S1), ["plot.png", "report.md"], `${what}: the outputs are as they were`);
}

describe("S13 · 对账之后什么都没变：产出不重传", { skip: POSIX_ONLY }, () => {
  test("S13 · 立即同步（对账）· 对账那一轮与之后的普通一轮都不发 mirror-file-put / mirror-files-set", async () => {
    const { app, linkId } = await shared();
    try {
      await quietAfter(
        app,
        linkId,
        async () => {
          await app.mirror.syncNow({ localWorkspaceId: WS_SHARED });
        },
        "sync now",
      );
    } finally {
      await app.cleanup();
    }
  });

  test("S13 · 重启（启动时对账）· 对账那一轮与之后的普通一轮都不发 mirror-file-put / mirror-files-set", async () => {
    const { app, linkId } = await shared();
    try {
      await quietAfter(
        app,
        linkId,
        async () => {
          await app.mirror.stop();
          await app.digests.flush();
          await app.boot();
        },
        "restart",
      );
    } finally {
      await app.cleanup();
    }
  });
});
