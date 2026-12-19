/**
 * 审计回放（P0-6）的单测：清单、步骤、截图 data URL、缺图可恢复、坏行跳过。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { computerUseAuditFile, computerUseShotDir } from "./audit.ts";
import { listTraceSummaries, readTraceSteps } from "./trace-replay.ts";

const created: string[] = [];

async function makeWorkbench(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orbita-trace-"));
  created.push(root);
  return root;
}

function record(traceId: string, seq: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    traceId,
    sessionId: "s1",
    seq,
    at: 1000 + seq,
    action: seq === 1 ? "screenshot" : "click",
    ok: true,
    args: {},
    durationMs: 12,
    ...overrides,
  });
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("trace replay", () => {
  test("清单：按最后动作倒序，统计步数 / 失败 / 截图，坏行跳过", async () => {
    const root = await makeWorkbench();
    const file = computerUseAuditFile(root);
    await mkdir(join(root, "computer-use"), { recursive: true });
    await writeFile(
      file,
      [
        record("t1", 1),
        record("t1", 2, { ok: false, failureKind: "selector", nextRung: "uia" }),
        "{broken",
        record("t2", 1, { at: 9000, shot: { path: "x", width: 10, height: 20, nativeWidth: 100, nativeHeight: 200 } }),
        JSON.stringify({ traceId: "t2", seq: 2, at: 9100, action: "click", ok: true, args: {}, durationMs: 1 }),
      ].join("\n"),
      "utf8",
    );
    const result = await listTraceSummaries({ workbenchPath: () => root }, "s1");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.traces.map((trace) => trace.traceId), ["t2", "t1"]);
    const t1 = result.traces.find((trace) => trace.traceId === "t1");
    assert.equal(t1?.steps, 2);
    assert.equal(t1?.failures, 1);
    assert.equal(t1?.shots, 0);
    const t2 = result.traces.find((trace) => trace.traceId === "t2");
    assert.equal(t2?.shots, 1);
    assert.equal(t2?.startedAt, 9000);
  });

  test("步骤：按 seq 排序，带失败分类 / 证据；截图读成 data URL", async () => {
    const root = await makeWorkbench();
    const file = computerUseAuditFile(root);
    const shotDir = computerUseShotDir(root, "t1");
    await mkdir(shotDir, { recursive: true });
    await writeFile(join(shotDir, "2.jpg"), Buffer.from([1, 2, 3]));
    await writeFile(
      file,
      [
        record("t1", 2, {
          ok: false,
          failureKind: "timeout",
          nextRung: "observe",
          evidence: { kind: "window", detail: "Edge" },
          error: "timed out",
          shot: { path: "ignored", width: 10, height: 20, nativeWidth: 100, nativeHeight: 200, mime: "image/jpeg" },
        }),
        record("t1", 1),
      ].join("\n"),
      "utf8",
    );
    const result = await readTraceSteps({ workbenchPath: () => root }, "s1", "t1");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.steps.map((step) => step.seq), [1, 2]);
    const failed = result.steps[1];
    assert.equal(failed?.failureKind, "timeout");
    assert.equal(failed?.nextRung, "observe");
    assert.equal(failed?.evidence?.kind, "window");
    assert.equal(failed?.shotDataUrl, "data:image/jpeg;base64,AQID");
    assert.equal(failed?.shotMissing, false);
    assert.equal(result.steps[0]?.shotDataUrl, null);
  });

  test("截图文件不在：shotMissing=true，整段回放不失败", async () => {
    const root = await makeWorkbench();
    const file = computerUseAuditFile(root);
    await mkdir(join(root, "computer-use"), { recursive: true });
    await writeFile(
      file,
      record("t1", 1, { shot: { path: "gone", width: 1, height: 1, nativeWidth: 1, nativeHeight: 1 } }),
      "utf8",
    );
    const result = await readTraceSteps({ workbenchPath: () => root }, "s1", "t1");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.steps[0]?.shotMissing, true);
    assert.equal(result.steps[0]?.shotDataUrl, null);
  });

  test("traceId 带路径：not-found（不接受外部路径）", async () => {
    const root = await makeWorkbench();
    const result = await readTraceSteps({ workbenchPath: () => root }, "s1", "../outside");
    assert.deepEqual(result, { ok: false, code: "not-found" });
  });

  test("没有工作台根：no-session", async () => {
    const result = await listTraceSummaries({ workbenchPath: () => null }, "s1");
    assert.deepEqual(result, { ok: false, code: "no-session" });
  });
});
