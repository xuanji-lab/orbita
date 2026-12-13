/**
 * 持久审计与截图归档（P0-5 / P0-6）。
 *
 * 断言的是「回放能不能成立」：按 traceId 读回同一轮的步骤、按 seq 排序、坏行跳过；
 * 截图原子写进 screenshots/<traceId>/<seq>.jpg 且能读回；**shot.data 与正文都不进 JSONL**。
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computerUseAuditFile,
  createComputerUseAuditWriter,
  listComputerUseTraces,
  readComputerUseTrace,
  type ComputerUseAuditRecord,
} from "./audit.ts";

let root = "";
before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-cu-audit-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

function record(overrides: Partial<ComputerUseAuditRecord>): ComputerUseAuditRecord {
  return {
    traceId: "trace-1",
    sessionId: "S",
    seq: 1,
    at: 1_000,
    action: "click",
    args: { x: 1, y: 2 },
    ok: true,
    durationMs: 3,
    ...overrides,
  };
}

describe("审计：JSONL + 截图", () => {
  test("按文件串行追加；按 traceId/seq 读回；坏行跳过；截图原子落盘且不回写 data", async () => {
    const workbench = join(root, "wb1");
    const audit = createComputerUseAuditWriter({ workbenchPath: () => workbench });
    const file = computerUseAuditFile(workbench);
    const jpeg = Buffer.from("fake-jpeg-bytes").toString("base64");
    const shotPath = await audit.archiveShot("S", "trace-1", 2, jpeg, "image/jpeg");
    assert.ok(shotPath !== null);
    assert.equal(shotPath.endsWith(join("screenshots", "trace-1", "2.jpg")), true);
    assert.deepEqual(await readFile(shotPath), Buffer.from("fake-jpeg-bytes"));

    await Promise.all([
      audit.append(record({ seq: 2, action: "screenshot", shot: { path: shotPath, width: 10, height: 8, nativeWidth: 20, nativeHeight: 16 } })),
      audit.append(record({ seq: 1, action: "click" })),
      audit.append(record({ traceId: "trace-2", seq: 1, action: "sandbox-observe" })),
    ]);
    await audit.flush();

    const raw = await readFile(file, "utf8");
    assert.equal(raw.includes(jpeg), false, "shot.data 绝不进 JSONL");
    assert.equal(raw.trim().split("\n").length, 3, "并发追加被串行化成三行");

    const steps = await readComputerUseTrace(file, "trace-1");
    assert.deepEqual(steps.map((step) => step.seq), [1, 2]);
    assert.deepEqual(steps.map((step) => step.action), ["click", "screenshot"]);
    assert.equal(steps[1]?.shot?.path, shotPath);
    assert.deepEqual(await listComputerUseTraces(file), ["trace-1", "trace-2"]);
  });

  test("坏行 / 半行 / 别的 trace 都不影响读回", async () => {
    const workbench = join(root, "wb2");
    const audit = createComputerUseAuditWriter({ workbenchPath: () => workbench });
    const file = computerUseAuditFile(workbench);
    await audit.append(record({ traceId: "T", seq: 1 }));
    await audit.append(record({ traceId: "T", seq: 2, action: "key" }));
    // 手工塞一条半行与一条非 JSON
    const { appendFile } = await import("node:fs/promises");
    await appendFile(file, '{"traceId":"T","seq":3,\nnot-json\n', "utf8");
    await audit.flush();

    const steps = await readComputerUseTrace(file, "T");
    assert.deepEqual(steps.map((step) => step.seq), [1, 2]);
  });

  test("读不存在的文件 / 不存在的 trace 返回空数组", async () => {
    assert.deepEqual(await readComputerUseTrace(join(root, "nope.jsonl"), "T"), []);
    const workbench = join(root, "wb3");
    const audit = createComputerUseAuditWriter({ workbenchPath: () => workbench });
    await audit.append(record({ traceId: "only", seq: 1 }));
    await audit.flush();
    assert.deepEqual(await readComputerUseTrace(computerUseAuditFile(workbench), "missing"), []);
  });

  test("拿不到工作台路径时不写盘、也不抛错", async () => {
    const audit = createComputerUseAuditWriter({ workbenchPath: () => null });
    await audit.append(record({}));
    assert.equal(await audit.archiveShot("S", "t", 1, "aGk=", undefined), null);
  });
});

describe("审计：截图扩展名", () => {
  test("PNG 写 .png（不把 PNG 字节塞进 .jpg）", async () => {
    const workbench = join(root, "wb4");
    const audit = createComputerUseAuditWriter({ workbenchPath: () => workbench });
    const path = await audit.archiveShot("S", "t", 1, "aGk=", "image/png");
    assert.ok(path !== null && path.endsWith("1.png"));
    await audit.flush();
    assert.equal((await stat(path)).isFile(), true);
  });
});
