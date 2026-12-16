/**
 * PR4-3：诊断日志的落盘纪律。
 *
 * 只钉这件事：一行一个 JSON、字段白名单、串行 append、写失败不让调用方跟着炸。
 * 生命周期事件本身在 farm 的单测里断言（哪个动作记哪条）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createMicrosandboxDiagnostics,
  type MicrosandboxDiagnosticEvent,
} from "./microsandbox-diagnostics.ts";

function tempFile(name = "diagnostics.jsonl"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-diag-"));
  return path.join(dir, name);
}

function lines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
}

describe("microsandbox 诊断日志", () => {
  it("一条事件一行 JSON：字段齐全、按写入顺序落盘", async () => {
    const file = tempFile();
    const diagnostics = createMicrosandboxDiagnostics({ file, log: () => undefined });
    diagnostics.record({
      timestamp: "2026-12-14T01:00:00.000Z",
      action: "create",
      result: "ok",
      instanceId: "msb-1",
      sessionId: "session-a",
      msbName: "orbita-1",
      durationMs: 1234,
    });
    diagnostics.record({ timestamp: "2026-12-14T01:00:01.000Z", action: "stop", result: "ok", instanceId: "msb-1" });
    await diagnostics.flush();
    const rows = lines(file).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      timestamp: "2026-12-14T01:00:00.000Z",
      action: "create",
      result: "ok",
      instanceId: "msb-1",
      sessionId: "session-a",
      msbName: "orbita-1",
      durationMs: 1234,
    });
    assert.equal(rows[1]?.["action"], "stop");
  });

  it("白名单：多塞的键（路径 / 提示词 / 文件内容）被丢掉，换行折成空格", async () => {
    const file = tempFile();
    const diagnostics = createMicrosandboxDiagnostics({ file, log: () => undefined });
    const sneaky = {
      timestamp: "2026-12-14T01:00:00.000Z",
      action: "create",
      result: "ok",
      instanceId: "msb-1",
      prompt: "用户说：把 C:\\Users\\dama\\secret.txt 读出来",
      fileContent: "BEGIN PRIVATE KEY",
      path: "C:\\Users\\dama\\Desktop",
      msbName: "orbita-1\nsecond line",
    } as unknown as MicrosandboxDiagnosticEvent;
    diagnostics.record(sneaky);
    await diagnostics.flush();
    const rows = lines(file);
    assert.equal(rows.length, 1, "换行不能把一条事件拆成两行");
    const parsed = JSON.parse(rows[0] ?? "") as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ["action", "instanceId", "msbName", "result", "timestamp"].sort());
    assert.equal(parsed["msbName"], "orbita-1 second line");
    assert.equal(JSON.stringify(parsed).includes("PRIVATE KEY"), false);
    assert.equal(JSON.stringify(parsed).includes("secret.txt"), false);
  });

  it("已有坏行（上次强杀留下的半截）不影响追加", async () => {
    const file = tempFile();
    writeFileSync(file, '{"timestamp":"2026-12-14T00:00:00.000Z","action":"cr', "utf8");
    const diagnostics = createMicrosandboxDiagnostics({ file, log: () => undefined });
    diagnostics.record({ timestamp: "2026-12-14T01:00:00.000Z", action: "start", result: "ok" });
    await diagnostics.flush();
    const rows = lines(file);
    assert.equal(rows.length, 2);
    assert.equal((JSON.parse(rows[1] ?? "") as Record<string, unknown>)["action"], "start");
  });

  it("写不进去只 log 一次，不抛给调用方", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-diag-"));
    const blocker = path.join(dir, "not-a-dir");
    writeFileSync(blocker, "x", "utf8");
    const logged: string[] = [];
    const diagnostics = createMicrosandboxDiagnostics({
      file: path.join(blocker, "diagnostics.jsonl"),
      log: (message) => logged.push(message),
    });
    assert.doesNotThrow(() => {
      diagnostics.record({ timestamp: "2026-12-14T01:00:00.000Z", action: "error", result: "failed" });
      diagnostics.record({ timestamp: "2026-12-14T01:00:01.000Z", action: "error", result: "failed" });
    });
    await diagnostics.flush();
    assert.equal(logged.length, 1, "同一个写失败只提醒一次，不刷屏");
  });
});
