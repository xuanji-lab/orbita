/**
 * PR2-1：Registry 的原子写、崩溃恢复与并发。不 spawn 任何东西，只碰临时目录里的 JSON。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SandboxInstanceRegistry, type SandboxRegistryRecord } from "./sandbox-registry.ts";

function tempFile(): { dir: string; file: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-registry-"));
  return { dir, file: path.join(dir, "instances.json") };
}

function record(overrides: Partial<SandboxRegistryRecord> = {}): SandboxRegistryRecord {
  return {
    instanceId: "msb-aaa",
    sessionId: "session-a",
    msbName: "orbita-aaaa",
    hostPort: 51001,
    viewerPort: 51002,
    state: "running",
    createdAt: "2026-12-12T00:00:00.000Z",
    lastActive: "2026-12-12T00:00:00.000Z",
    templateId: "orbita-linux-desktop",
    ...overrides,
  };
}

function newRegistry(file: string, now?: () => Date): SandboxInstanceRegistry {
  return new SandboxInstanceRegistry({
    file,
    ...(now === undefined ? {} : { now }),
    log: () => undefined,
  });
}

describe("SandboxInstanceRegistry", () => {
  it("写入后重新加载：记录逐字段一致，且不留下临时文件", async () => {
    const { dir, file } = tempFile();
    const registry = newRegistry(file);
    await registry.load();
    await registry.upsert(record());
    await registry.upsert(record({ instanceId: "msb-bbb", sessionId: "session-b", msbName: "orbita-bbbb", hostPort: 51003, viewerPort: 51004 }));

    const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, [], "原子写不应留下临时文件");

    const reopened = newRegistry(file);
    const report = await reopened.load();
    assert.equal(report.corrupt, null);
    assert.equal(report.accepted, 2);
    assert.deepEqual(reopened.list(), [record(), record({ instanceId: "msb-bbb", sessionId: "session-b", msbName: "orbita-bbbb", hostPort: 51003, viewerPort: 51004 })]);
  });

  it("文件不存在 = 空表，不创建文件", async () => {
    const { dir, file } = tempFile();
    const registry = newRegistry(file);
    const report = await registry.load();
    assert.equal(report.accepted, 0);
    assert.equal(existsSync(file), false);
    assert.deepEqual(readdirSync(dir), []);
  });

  it("并发 upsert 不丢记录（40 条全部落盘）", async () => {
    const { file } = tempFile();
    const registry = newRegistry(file);
    await registry.load();
    const writes = Array.from({ length: 40 }, (_, index) =>
      registry.upsert(
        record({
          instanceId: `msb-${index}`,
          sessionId: `session-${index}`,
          msbName: `orbita-${index}`,
          hostPort: 52_000 + index,
          viewerPort: 53_000 + index,
        }),
      ),
    );
    await Promise.all(writes);
    const reopened = newRegistry(file);
    const report = await reopened.load();
    assert.equal(report.accepted, 40);
    assert.equal(report.skipped, 0);
    assert.deepEqual(
      reopened.list().map((item) => item.instanceId).sort(),
      Array.from({ length: 40 }, (_, index) => `msb-${index}`).sort(),
    );
  });

  it("并发 patch / remove 串行化：最终状态与逐条执行一致", async () => {
    const { file } = tempFile();
    const frozen = () => new Date("2026-12-12T00:00:00.000Z");
    const registry = newRegistry(file, frozen);
    await registry.load();
    await registry.upsert(record());
    await registry.upsert(record({ instanceId: "msb-bbb", sessionId: "session-b", msbName: "orbita-bbbb" }));
    await Promise.all([
      registry.patch("msb-aaa", { state: "stopped" }),
      registry.patch("msb-bbb", { state: "error" }),
      registry.remove("msb-aaa"),
      registry.patch("msb-bbb", { state: "stopped", touch: true }),
    ]);
    const reopened = newRegistry(file, frozen);
    await reopened.load();
    assert.deepEqual(reopened.list(), [
      record({ instanceId: "msb-bbb", sessionId: "session-b", msbName: "orbita-bbbb", state: "stopped" }),
    ]);
  });

  it("坏文件先备份再从空表起：备份里有原文，之后还能正常写", async () => {
    const { dir, file } = tempFile();
    writeFileSync(file, "{ this is not json", "utf8");
    const registry = newRegistry(file, () => new Date("2026-12-12T01:02:03.456Z"));
    const report = await registry.load();
    assert.notEqual(report.corrupt, null);
    const backup = report.corrupt?.backupPath ?? "";
    assert.ok(backup.startsWith(file));
    assert.equal(readFileSync(backup, "utf8"), "{ this is not json");
    assert.deepEqual(registry.list(), []);
    assert.ok(readdirSync(dir).some((name) => name.includes(".corrupt-")));

    await registry.upsert(record());
    const reopened = newRegistry(file);
    assert.equal((await reopened.load()).accepted, 1);
  });

  it("形状不完整的记录被跳过（不整份失败），可复核的记录保留", async () => {
    const { file } = tempFile();
    writeFileSync(
      file,
      JSON.stringify({
        schema: 1,
        instances: [{ ...record(), hostPort: "51001" }, record()],
      }),
      "utf8",
    );
    const registry = newRegistry(file);
    const report = await registry.load();
    assert.equal(report.accepted, 1);
    assert.equal(report.skipped, 1);
    assert.deepEqual(registry.list(), [record()]);
  });

  it("patch 不存在的记录返回 null，不凭空造一条", async () => {
    const { file } = tempFile();
    const registry = newRegistry(file);
    await registry.load();
    assert.equal(await registry.patch("msb-none", { state: "stopped" }), null);
    assert.deepEqual(registry.list(), []);
  });
});
